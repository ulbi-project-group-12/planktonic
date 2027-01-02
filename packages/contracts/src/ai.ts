import { z } from 'zod';
import { ChannelId } from './channel.js';
import { type ErrorCode } from './errors.js';
import { seqCursor } from './message.js';
import { ProjectKey } from './project.js';
import { ReadSeq } from './read-state.js';
import { TaskDescriptionSchema, TaskTitleSchema } from './task.js';
import { WorkspaceSlug } from './workspace.js';

/**
 * The AI request contract (UL-383, STACK §7.4): one row per question or summary a user asks for.
 * `POST /ai/requests` stores it `QUEUED` and enqueues a job; the worker runs it and reports
 * progress over the socket (`ai:status`, `ai:delta` in realtime.ts) to the author's `user:{id}`
 * room only. Socket delivery is at most once, so after a (re)connect the client reads
 * `GET /ai/requests/:requestId`, which is always the truth.
 *
 * ```text
 * QUEUED ──► RUNNING ──► DONE
 *    │          │    └─► ERROR
 *    └──────────┴──────► CANCELLED   (POST /ai/requests/:requestId/cancel, the author only)
 * QUEUED ──► ERROR                   (ai.queue_timeout: waited longer than the queue limit)
 * ```
 *
 * `DONE`, `ERROR` and `CANCELLED` are terminal: a request never leaves them.
 */

export const AI_QUESTION_MAX_LENGTH = 2_000;

const NUL = '\u0000';

/** What the user asks the assistant for. */
export const AiKind = z.enum([
  'CATCHUP',
  'QA',
  'TASKS',
  'PROJECT_SUMMARY',
  'WEEKLY',
  'STANDUP',
  'DECISION',
]);

export type AiKind = z.infer<typeof AiKind>;

/** Where a request is in its life; see the diagram at the top of this file. */
export const AiStatus = z.enum(['QUEUED', 'RUNNING', 'DONE', 'ERROR', 'CANCELLED']);

export type AiStatus = z.infer<typeof AiStatus>;

/** The statuses a request never leaves. Cancelling one of them answers `409`. */
export const AI_TERMINAL_STATUSES = [
  'DONE',
  'ERROR',
  'CANCELLED',
] as const satisfies readonly AiStatus[];

export function isAiTerminalStatus(status: AiStatus): boolean {
  return (AI_TERMINAL_STATUSES as readonly AiStatus[]).includes(status);
}

/**
 * The data a request reads. The api checks that the author may read the whole scope when the
 * request is created, and the retrieval itself only ever sees what the author may read (STACK
 * §7.3). Which kinds accept which scope types is a rule of the api service, not of this schema:
 * `TASKS` takes only a `THREAD` of a project's channel (UL-409), `CATCHUP` only a `CHANNEL` that is
 * no direct or group conversation (UL-405).
 */
export const AiScope = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('WORKSPACE'), workspaceSlug: WorkspaceSlug }),
    z.object({ type: z.literal('PROJECT'), workspaceSlug: WorkspaceSlug, projectKey: ProjectKey }),
    z.object({ type: z.literal('CHANNEL'), workspaceSlug: WorkspaceSlug, channelId: ChannelId }),
    z.object({
      type: z.literal('THREAD'),
      workspaceSlug: WorkspaceSlug,
      channelId: ChannelId,
      rootMessageId: z.uuid(),
    }),
  ])
  .meta({ id: 'AiScope' });

export type AiScope = z.infer<typeof AiScope>;

/** The user's question: trimmed, non-empty, limited length, no NUL. */
export const AiQuestionSchema = z
  .string()
  .trim()
  .min(1)
  .max(AI_QUESTION_MAX_LENGTH)
  .refine((question) => !question.includes(NUL), {
    error: 'Question must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * Body of `POST /ai/requests`. `question` is required for `QA` and refused for every other kind;
 * `null` means no question, as an absent field does (generated clients may send `null` for an
 * unset optional field).
 * `afterSeq` is for `CATCHUP` only: summarize the messages of the channel with a greater `seq`. Send the
 * position the channel was opened with, as the reader's own pointer moves on as soon as the messages
 * are on screen. Without it that pointer counts, as it is when the request is made.
 * `clientRequestId` makes the call idempotent: a retry with the same id returns the request stored
 * by the first call and spends no quota (the same rule as `clientMsgId` for messages). This holds while
 * the request is stored: it is deleted 30 days after it ended, and a call with its id after that is a
 * new request, which runs and spends quota.
 */
export const CreateAiRequestSchema = z
  .object({
    kind: AiKind,
    scope: AiScope,
    question: AiQuestionSchema.nullish(),
    afterSeq: seqCursor('afterSeq', true).nullish(),
    clientRequestId: z.uuid(),
  })
  .superRefine((body, ctx) => {
    if (body.kind === 'QA' && body.question == null) {
      ctx.addIssue({
        code: 'custom',
        path: ['question'],
        message: 'A question is required',
        params: { code: 'validation.required' },
      });
    }
    if (body.kind !== 'QA' && body.question != null) {
      ctx.addIssue({
        code: 'custom',
        path: ['question'],
        message: 'Only a QA request takes a question',
        params: { code: 'validation.invalid_format' },
      });
    }
    if (body.kind !== 'CATCHUP' && body.afterSeq != null) {
      ctx.addIssue({
        code: 'custom',
        path: ['afterSeq'],
        message: 'Only a CATCHUP request takes a position',
        params: { code: 'validation.invalid_format' },
      });
    }
  });

export type CreateAiRequest = z.infer<typeof CreateAiRequestSchema>;

/** Path params of `GET /ai/requests/:requestId` and `POST /ai/requests/:requestId/cancel`. */
export const AiRequestIdParamsSchema = z.object({ requestId: z.uuid() });

export type AiRequestIdParams = z.infer<typeof AiRequestIdParamsSchema>;

/** What a citation points at; each maps to a deep link in the app (STACK §7.4). */
export const AiSourceType = z.enum(['MESSAGE', 'TASK', 'DECISION', 'STANDUP_ANSWER']);

export type AiSourceType = z.infer<typeof AiSourceType>;

/**
 * A path inside the app: it starts with one `/`. `//host/...` and `/\host/...` are refused,
 * because a browser resolves them against another origin.
 */
const AiInAppPath = z.string().regex(/^\/(?![/\\])/, { error: 'Expected an in-app path' });

/**
 * One numbered source of an answer, as the **reader** may follow it right now. Access is checked
 * again every time a request is read, not only when it was generated (STACK §7.4), so the state
 * can change between two reads of the same request:
 *
 * - `AVAILABLE`: the reader may open it; `url` is the in-app path, `text` a short excerpt.
 * - `DELETED`: the source was deleted; the client shows "message deleted" and no link.
 * - `NO_ACCESS`: the reader may not open it (left the channel, made private, ...). It carries
 *   neither a link nor any text, so nothing of the source leaks.
 *
 * `n` is the number the answer text refers to (`[1]`, `[2]`, ...). Only an `AVAILABLE` citation is
 * sent with `sourceId` (UL-399): the others do not name their source. It stays optional there,
 * because the api stores every citation as a `NO_ACCESS` pointer with its id.
 */
const citationBase = {
  n: z.int().positive(),
  sourceType: AiSourceType,
};
const closedCitation = { ...citationBase, sourceId: z.uuid().optional() };

export const AiCitation = z
  .discriminatedUnion('state', [
    z.object({
      ...citationBase,
      sourceId: z.uuid(),
      state: z.literal('AVAILABLE'),
      url: AiInAppPath,
      text: z.string(),
    }),
    z.object({ ...closedCitation, state: z.literal('DELETED') }),
    z.object({ ...closedCitation, state: z.literal('NO_ACCESS') }),
  ])
  .meta({ id: 'AiCitation' });

export type AiCitation = z.infer<typeof AiCitation>;

export type AiCitationState = AiCitation['state'];

/** How many tasks one draft may hold; the server drops the rest of the model's answer. */
export const AI_TASK_DRAFTS_MAX = 10;

/**
 * One task the assistant proposes (UL-409), under the rules of a real task's fields so that it can
 * be created as it is. A draft creates nothing: the user edits it and sends the tasks they keep
 * through the ordinary task API. `assigneeId` was a project member when the draft was made, or
 * `null` for "not assigned"; creating the task checks it again.
 */
export const AiTaskDraftSchema = z
  .object({
    title: TaskTitleSchema,
    description: TaskDescriptionSchema,
    assigneeId: z.uuid().nullable(),
  })
  .meta({ id: 'AiTaskDraft' });

export type AiTaskDraft = z.infer<typeof AiTaskDraftSchema>;

export const AiTaskDraftsSchema = z.array(AiTaskDraftSchema).max(AI_TASK_DRAFTS_MAX);

/**
 * What a catch-up covers (UL-405). `missed` are the messages of other people in the channel after
 * `afterSeq` that were not deleted: the reader's own are not missed, as in `unreadCount`, which counts
 * deleted ones too and so may be larger. `covered` are those of them the summary was written from, the
 * newest ones that fit and have a text, so never more than `missed`. `toSeq` is the newest covered one,
 * or `afterSeq` when there is none.
 */
export const AiCatchupSchema = z
  .object({
    afterSeq: ReadSeq,
    toSeq: ReadSeq,
    missed: z.int().nonnegative(),
    covered: z.int().nonnegative(),
  })
  .meta({ id: 'AiCatchup' });

export type AiCatchup = z.infer<typeof AiCatchupSchema>;

/**
 * The outcome of a `DONE` request. `text` is Markdown (rendered with HTML off) that refers to
 * `citations` by their `n`. `sufficient: false` means the data the author may read was not enough
 * for an answer; `text` then says so instead of guessing (STACK §7.4).
 *
 * `taskDrafts` is there for a `TASKS` request only, and may be empty: the thread holds no work.
 * `catchup` is there for a `CATCHUP` request only. With `missed: 0` there was nothing to summarize, and
 * no model was asked.
 */
export const AiResult = z
  .object({
    text: z.string(),
    sufficient: z.boolean(),
    citations: z.array(AiCitation),
    taskDrafts: AiTaskDraftsSchema.optional(),
    catchup: AiCatchupSchema.optional(),
  })
  .meta({ id: 'AiResult' });

export type AiResult = z.infer<typeof AiResult>;

/**
 * Why a request ended in `ERROR`. Every code is an ordinary {@link ErrorCode}, so the client
 * shows its text from the same `errors.api` dictionary as any api error.
 */
export const AI_REQUEST_ERROR_CODES = [
  'ai.disabled',
  'ai.queue_timeout',
  'ai.generation_failed',
  'ai.source_gone',
  'ai.provider_unauthorized',
  'ai.provider_unreachable',
  'ai.provider_model_not_found',
  'ai.provider_timeout',
  'ai.provider_refused',
  'ai.token_budget_exhausted',
  'ai.workspace_token_budget_exhausted',
  'ai.daily_requests_exhausted',
  'ai.workspace_daily_requests_exhausted',
] as const satisfies readonly ErrorCode[];

export type AiRequestErrorCode = (typeof AI_REQUEST_ERROR_CODES)[number];

export const AiRequestError = z
  .object({
    code: z.enum(AI_REQUEST_ERROR_CODES),
    /** The English fallback text of `code`; never the provider's raw message. */
    message: z.string(),
  })
  .meta({ id: 'AiRequestError' });

export type AiRequestError = z.infer<typeof AiRequestError>;

/** Queue position, 1 for the next request to run. */
export const AiQueuePosition = z.int().positive();

/** Estimated wait in milliseconds. */
export const AiEtaMs = z.int().nonnegative();

/**
 * An AI request as its author sees it: the answer of every `/ai/requests` route.
 *
 * - `position` is set only while `QUEUED`, and even then may be `null` until it is computed; it
 *   is `null` in every other status.
 * - `etaMs` is an estimate while `QUEUED` or `RUNNING` and may be absent at any time, e.g. while
 *   the provider asked to slow down and gave no exact wait.
 * - `result` is set only when `DONE`; `error` only when `ERROR`. A `DONE` request has `result: null`
 *   while its author cannot read its scope or a source the answer was written from (they left the
 *   project or a channel, the thread was deleted).
 * - `afterSeq` is the position a `CATCHUP` summarizes from: send it again to repeat the request.
 * - `finishedAt` is set once the request reaches a terminal status.
 */
export const AiRequest = z
  .object({
    id: z.uuid(),
    kind: AiKind,
    scope: AiScope,
    question: z.string().nullable(),
    afterSeq: ReadSeq.optional(),
    status: AiStatus,
    position: AiQueuePosition.nullable(),
    etaMs: AiEtaMs.optional(),
    result: AiResult.nullable(),
    error: AiRequestError.nullable(),
    createdAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'AiRequest' });

export type AiRequest = z.infer<typeof AiRequest>;

/**
 * `429` on `POST /ai/requests` when the server's shared daily AI quota is spent (STACK §7.4,
 * lead's decision 2026-12-09). Unlike the per-user `request.rate_limited`, waiting a few seconds
 * does not help: the client says "the daily limit is reached, it resets at …" from `resetAt`.
 * The wait is sent the same way as for every other `429` (UL-417): `retryAfterMs` in the body
 * and a `Retry-After` header in whole seconds.
 */
export const AI_QUOTA_EXHAUSTED_CODE = 'ai.quota_exhausted';

export const AiQuotaExhaustedResponse = z
  .object({
    statusCode: z.literal(429),
    code: z.literal(AI_QUOTA_EXHAUSTED_CODE),
    message: z.string(),
    error: z.string(),
    retryAfterMs: z.int().positive(),
    resetAt: z.iso.datetime(),
  })
  .meta({
    id: 'AiQuotaExhaustedResponse',
    description: 'The shared daily AI quota is spent; it resets at `resetAt`.',
  });

export type AiQuotaExhaustedResponse = z.infer<typeof AiQuotaExhaustedResponse>;

/**
 * `429` on `POST /ai/requests` when a daily token budget has no room for one more request (UL-386):
 * the caller's own, or the one of the workspace, which others have spent as well. Both come back at
 * `resetAt`. Told apart by the code, so each has its own text. The other fields are those of
 * {@link AiQuotaExhaustedResponse}.
 */
export const AI_TOKEN_BUDGET_EXHAUSTED_CODE = 'ai.token_budget_exhausted';
export const AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE = 'ai.workspace_token_budget_exhausted';

export const AiTokenBudgetExhaustedResponse = AiQuotaExhaustedResponse.extend({
  code: z.enum([AI_TOKEN_BUDGET_EXHAUSTED_CODE, AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE]),
}).meta({
  id: 'AiTokenBudgetExhaustedResponse',
  description: 'The daily token budget of the caller or of the workspace is spent until `resetAt`.',
});

export type AiTokenBudgetExhaustedResponse = z.infer<typeof AiTokenBudgetExhaustedResponse>;

/**
 * `429` on `POST /ai/requests` when the day's number of requests is used up (UL-1074): the caller's
 * own, or the one of the workspace. It comes back at `resetAt`, together with the token budgets.
 */
export const AI_DAILY_REQUESTS_EXHAUSTED_CODE = 'ai.daily_requests_exhausted';
export const AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE = 'ai.workspace_daily_requests_exhausted';

export const AiDailyRequestsExhaustedResponse = AiQuotaExhaustedResponse.extend({
  code: z.enum([AI_DAILY_REQUESTS_EXHAUSTED_CODE, AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE]),
}).meta({
  id: 'AiDailyRequestsExhaustedResponse',
  description:
    'The caller or the workspace has asked as many AI requests as a day allows, until `resetAt`.',
});

export type AiDailyRequestsExhaustedResponse = z.infer<typeof AiDailyRequestsExhaustedResponse>;
