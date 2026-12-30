import { type AiTaskDraft, errorMessage } from '@app/contracts';
import type { RequestHandler } from 'msw';
import {
  getAiRequestCancelMockHandler200,
  getAiRequestCancelMockHandler409,
  getAiRequestCreateMockHandler201,
  getAiRequestCreateMockHandler429,
  getAiRequestCreateMockHandler503,
  getAiRequestGetMockHandler200,
} from '../api/generated/api.msw';
import type {
  AiCitation,
  AiQuotaExhaustedResponse,
  AiRequest,
  AiRequestCancel409,
  AiRequestCreate503,
} from '../api/generated/models';

/**
 * The states of an AI request the panel draws (UL-383, built for UL-401/UL-404), on top of the
 * Orval handlers so that a contract change breaks them at compile time:
 *
 * | Scenario          | `POST /ai/requests` | `GET /ai/requests/:id`                | `.../cancel`  |
 * | ----------------- | ------------------- | ------------------------------------- | ------------- |
 * | `queued`          | `201` queued        | `QUEUED`, third in line, ~45 s        | `CANCELLED`   |
 * | `running`         | `201` queued        | `RUNNING`, a partial wait             | `CANCELLED`   |
 * | `done`            | `201` queued        | `DONE`, answer with three citations   | `409`         |
 * | `hidden`          | `201` queued        | `DONE`, the reader may not see it     | `409`         |
 * | `catch-up`        | `201` queued        | `DONE`, points on all that was missed | `409`         |
 * | `catch-up-capped` | `201` queued        | `DONE`, on 60 of 340 missed           | `409`         |
 * | `nothing-missed`  | `201` queued        | `DONE`, no answer and no sources      | `409`         |
 * | `error`           | `201` queued        | `ERROR` `ai.queue_timeout`            | `409`         |
 * | `error-final`     | `201` queued        | `ERROR` `ai.disabled`, not retried    | `409`         |
 * | `queued-long`     | `201` queued        | `QUEUED`, about 4 minutes             | `CANCELLED`   |
 * | `cancelled`       | `201` queued        | `CANCELLED`                           | `409`         |
 * | `quota-exhausted` | `429` quota         | (none: nothing was created)           | (none)        |
 * | `disabled`        | `503` switched off  | (none: nothing was created)           | (none)        |
 *
 * ```ts
 * export const Queued: Story = { loaders: withApiMocks(...aiRequestHandlers('queued')) };
 * ```
 *
 * The streamed text (`ai:delta`) and status pushes (`ai:status`) go over the socket, which MSW
 * does not mock; a story shows the state `GET` returns.
 */
export const AI_REQUEST_MOCK_SCENARIOS = [
  'queued',
  'running',
  'done',
  'hidden',
  'catch-up',
  'catch-up-capped',
  'nothing-missed',
  'error',
  'error-final',
  'queued-long',
  'cancelled',
  'quota-exhausted',
  'disabled',
] as const;

export type AiRequestMockScenario = (typeof AI_REQUEST_MOCK_SCENARIOS)[number];

type AiRequestMockState = Exclude<AiRequestMockScenario, 'quota-exhausted' | 'disabled'>;

export const AI_REQUEST_MOCK_ID = '019a8f00-0000-7000-8000-000000000a01';

const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const CREATED_AT = '2026-12-09T10:00:00.000Z';
const FINISHED_AT = '2026-12-09T10:00:42.000Z';

const base: AiRequest = {
  id: AI_REQUEST_MOCK_ID,
  kind: 'QA',
  scope: { type: 'WORKSPACE', workspaceSlug: 'alpha-team' },
  question: 'Когда запуск?',
  status: 'QUEUED',
  position: null,
  result: null,
  error: null,
  createdAt: CREATED_AT,
  finishedAt: null,
};

/** A finished catch-up (UL-405): `missed` messages after the position, `covered` of them read. */
function caughtUp(missed: number, covered: number): AiRequest {
  const source = (n: number, text: string): AiCitation => ({
    n,
    sourceType: 'MESSAGE',
    sourceId: `019a8f00-0000-7000-8000-00000000030${String(n)}`,
    state: 'AVAILABLE',
    url: `/workspaces/alpha-team/channels/${CHANNEL_ID}?message=019a8f00-0000-7000-8000-00000000030${String(n)}`,
    text,
  });
  return {
    ...base,
    kind: 'CATCHUP',
    scope: { type: 'CHANNEL', workspaceSlug: 'alpha-team', channelId: CHANNEL_ID },
    question: null,
    afterSeq: '120',
    status: 'DONE',
    finishedAt: FINISHED_AT,
    result: {
      text:
        covered > 0
          ? '- Запуск перенесли на пятницу [1]\n- Ревью миграции взяла Мария [2]'
          : 'Вы ничего не пропустили.',
      sufficient: covered > 0,
      citations:
        covered > 0
          ? [
              source(1, 'Переносим запуск на пятницу, ждём ревью.'),
              source(2, 'Возьму ревью миграции на себя.'),
            ]
          : [],
      catchup: { afterSeq: '120', toSeq: String(120 + missed), missed, covered },
    },
  };
}

const REQUESTS: Record<AiRequestMockState, AiRequest> = {
  queued: { ...base, position: 3, etaMs: 45_000 },
  running: { ...base, status: 'RUNNING', etaMs: 8_000 },
  done: {
    ...base,
    status: 'DONE',
    finishedAt: FINISHED_AT,
    result: {
      // With a link and a picture a model was talked into: neither may lead anywhere (UL-403).
      text: [
        'Запуск перенесли на **пятницу** [1]. Задачу на миграцию закрыли [2]. Одно сообщение удалено [3].',
        '[Подробности](https://evil.example/?q=secret) ![график](https://evil.example/p.png?q=secret)',
      ].join('\n\n'),
      sufficient: true,
      citations: [
        {
          n: 1,
          sourceType: 'MESSAGE',
          sourceId: '019a8f00-0000-7000-8000-000000000302',
          state: 'AVAILABLE',
          url: `/workspaces/alpha-team/channels/${CHANNEL_ID}?message=019a8f00-0000-7000-8000-000000000302`,
          text: 'Переносим запуск на пятницу, ждём ревью.',
        },
        {
          n: 2,
          sourceType: 'TASK',
          state: 'NO_ACCESS',
        },
        {
          n: 3,
          sourceType: 'MESSAGE',
          state: 'DELETED',
        },
      ],
    },
  },
  hidden: { ...base, status: 'DONE', finishedAt: FINISHED_AT },
  'catch-up': caughtUp(12, 12),
  'catch-up-capped': caughtUp(340, 60),
  'nothing-missed': caughtUp(0, 0),
  error: {
    ...base,
    status: 'ERROR',
    finishedAt: FINISHED_AT,
    error: { code: 'ai.queue_timeout', message: errorMessage('ai.queue_timeout') },
  },
  'error-final': {
    ...base,
    status: 'ERROR',
    finishedAt: FINISHED_AT,
    error: { code: 'ai.disabled', message: errorMessage('ai.disabled') },
  },
  'queued-long': { ...base, position: 40, etaMs: 4 * 60_000 },
  cancelled: { ...base, status: 'CANCELLED', finishedAt: FINISHED_AT },
};

/** The request `GET /ai/requests/:id` answers in a scenario: a fresh copy, safe to change. */
export function aiRequestMock(state: AiRequestMockState): AiRequest {
  return structuredClone(REQUESTS[state]);
}

/** The `429` of a spent shared daily quota: resets at the next midnight UTC. */
export function aiQuotaExhaustedMock(): AiQuotaExhaustedResponse {
  return {
    statusCode: 429,
    code: 'ai.quota_exhausted',
    message: errorMessage('ai.quota_exhausted'),
    error: 'Too Many Requests',
    retryAfterMs: 50_400_000,
    resetAt: '2026-12-10T00:00:00.000Z',
  };
}

/** What the assistant found in a thread (`TASKS`, UL-409); an assignee is a member of the project. */
export function aiTaskDraftsMock(assigneeId: string | null = null): AiTaskDraft[] {
  return [
    {
      title: 'Перенести запуск на пятницу',
      description: 'Предупредить команду и поправить дату в плане.',
      assigneeId,
    },
    { title: 'Дождаться ревью миграции', description: '', assigneeId: null },
    { title: 'Обновить инструкцию', description: 'Раздел про откат.', assigneeId: null },
  ];
}

const alreadyFinished: AiRequestCancel409 = {
  statusCode: 409,
  code: 'ai.request_already_finished',
  message: errorMessage('ai.request_already_finished'),
  error: 'Conflict',
};

/** The `503` while the platform admin has the assistant switched off. */
const switchedOff: AiRequestCreate503 = {
  statusCode: 503,
  code: 'ai.disabled',
  message: errorMessage('ai.disabled'),
  error: 'Service Unavailable',
};

/**
 * The handlers of one scenario, for `withApiMocks(...)` in a story or `server.use(...)` in a test.
 * The created request echoes the body's kind, scope, question and position.
 */
export function aiRequestHandlers(
  scenario: AiRequestMockScenario,
  workspaceSlug = 'alpha-team',
): RequestHandler[] {
  /** The stored state as a request of this workspace: a retry from it asks about the same one. */
  const stored = (state: AiRequestMockState, id: unknown): AiRequest => {
    const request = aiRequestMock(state);
    return { ...request, id: String(id), scope: { ...request.scope, workspaceSlug } };
  };
  if (scenario === 'quota-exhausted') {
    return [getAiRequestCreateMockHandler429(aiQuotaExhaustedMock())];
  }
  if (scenario === 'disabled') return [getAiRequestCreateMockHandler503(switchedOff)];
  const finished =
    scenario === 'done' ||
    scenario === 'hidden' ||
    scenario === 'catch-up' ||
    scenario === 'catch-up-capped' ||
    scenario === 'nothing-missed' ||
    scenario === 'error' ||
    scenario === 'error-final' ||
    scenario === 'cancelled';
  return [
    getAiRequestCreateMockHandler201(async ({ request }) => {
      const { kind, scope, question, afterSeq } = await request.json();
      return {
        ...aiRequestMock('queued'),
        kind,
        scope,
        question: question ?? null,
        ...(afterSeq == null ? {} : { afterSeq }),
      };
    }),
    getAiRequestGetMockHandler200(({ params }) => stored(scenario, params.requestId)),
    finished
      ? getAiRequestCancelMockHandler409(alreadyFinished)
      : getAiRequestCancelMockHandler200(({ params }) => stored('cancelled', params.requestId)),
  ];
}

/**
 * The handlers of a finished `TASKS` request: `[]` when the thread holds no work, `null` when its
 * author can no longer read the thread, so the api hides the result.
 */
export function aiTaskDraftsHandlers(drafts: AiTaskDraft[] | null): RequestHandler[] {
  return [
    getAiRequestGetMockHandler200(({ params }) => ({
      ...aiRequestMock('done'),
      id: params.requestId,
      kind: 'TASKS',
      // The api's own English line, as `ai-requests` answers it; a screen shows its own words.
      result: drafts && {
        text: 'Task drafts',
        sufficient: drafts.length > 0,
        citations: [],
        taskDrafts: drafts,
      },
    })),
    ...aiRequestHandlers('queued'),
  ];
}
