import {
  AiQuotaExhaustedResponse,
  AiRequest,
  type CreateAiRequest,
  HttpErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { server } from '../api-mocks-node';
import {
  AI_REQUEST_MOCK_ID,
  AI_REQUEST_MOCK_SCENARIOS,
  aiRequestHandlers,
  aiRequestMock,
  aiTaskDraftsHandlers,
  aiTaskDraftsMock,
} from './ai-requests';

const API = 'http://api.example.invalid/api/ai/requests';

const body: CreateAiRequest = {
  kind: 'QA',
  scope: { type: 'WORKSPACE', workspaceSlug: 'alpha-team' } as CreateAiRequest['scope'],
  question: 'Когда запуск?',
  clientRequestId: '019a8f00-0000-4000-8000-000000000a09',
};

function post(path = '') {
  return fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** The scenarios not named after the status they answer. */
const STATUS_OF: Partial<Record<string, string>> = {
  hidden: 'DONE',
  'catch-up': 'DONE',
  'catch-up-capped': 'DONE',
  'nothing-missed': 'DONE',
  'error-final': 'ERROR',
  'queued-long': 'QUEUED',
};
const statusOf = (scenario: string) => STATUS_OF[scenario] ?? scenario.toUpperCase();

describe('aiRequestMock', () => {
  it.each([
    'queued',
    'running',
    'done',
    'hidden',
    'catch-up',
    'catch-up-capped',
    'nothing-missed',
    'error',
    'cancelled',
  ] as const)('gives a %s request that matches the contract', (state) => {
    expect(AiRequest.parse(aiRequestMock(state)).status).toBe(statusOf(state));
  });

  it('puts a queued request third in line with a wait', () => {
    expect(aiRequestMock('queued')).toMatchObject({ position: 3, etaMs: 45_000 });
  });

  it('cites an available, a forbidden and a deleted source', () => {
    expect(aiRequestMock('done').result?.citations.map(({ state }) => state)).toEqual([
      'AVAILABLE',
      'NO_ACCESS',
      'DELETED',
    ]);
  });
});

describe('aiRequestHandlers', () => {
  it.each(
    AI_REQUEST_MOCK_SCENARIOS.filter(
      (scenario) => scenario !== 'quota-exhausted' && scenario !== 'disabled',
    ),
  )('%s: creates a queued request from the body and reads the scenario state', async (scenario) => {
    server.use(...aiRequestHandlers(scenario));

    const created = await post();
    expect(created.status).toBe(201);
    expect(AiRequest.parse(await created.json())).toMatchObject({
      status: 'QUEUED',
      kind: 'QA',
      scope: body.scope,
      question: body.question,
    });

    const read = await fetch(`${API}/${AI_REQUEST_MOCK_ID}`);
    expect(read.status).toBe(200);
    expect(AiRequest.parse(await read.json())).toMatchObject({
      id: AI_REQUEST_MOCK_ID,
      status: statusOf(scenario),
    });
  });

  it('answers about the workspace it was set up for', async () => {
    server.use(...aiRequestHandlers('error', 'other-team'));
    const read = await fetch(`${API}/${AI_REQUEST_MOCK_ID}`);
    expect(AiRequest.parse(await read.json()).scope.workspaceSlug).toBe('other-team');
  });

  it.each(['queued', 'running'] as const)('%s: cancels the request', async (scenario) => {
    server.use(...aiRequestHandlers(scenario));
    const response = await post(`/${AI_REQUEST_MOCK_ID}/cancel`);
    expect(response.status).toBe(200);
    expect(AiRequest.parse(await response.json()).status).toBe('CANCELLED');
  });

  it.each(['done', 'hidden', 'error', 'error-final', 'cancelled'] as const)(
    '%s: refuses to cancel a finished request',
    async (scenario) => {
      server.use(...aiRequestHandlers(scenario));
      const response = await post(`/${AI_REQUEST_MOCK_ID}/cancel`);
      expect(response.status).toBe(409);
      expect(HttpErrorResponse.parse(await response.json()).code).toBe(
        'ai.request_already_finished',
      );
    },
  );

  it('disabled: refuses to create while the assistant is switched off', async () => {
    server.use(...aiRequestHandlers('disabled'));
    const response = await post();
    expect(response.status).toBe(503);
    expect(HttpErrorResponse.parse(await response.json()).code).toBe('ai.disabled');
  });

  it('quota-exhausted: refuses to create with the shared quota body', async () => {
    server.use(...aiRequestHandlers('quota-exhausted'));
    const response = await post();
    expect(response.status).toBe(429);
    expect(AiQuotaExhaustedResponse.parse(await response.json())).toMatchObject({
      code: 'ai.quota_exhausted',
      resetAt: '2026-12-10T00:00:00.000Z',
    });
  });
});

describe('aiTaskDraftsHandlers', () => {
  it.each([
    ['drafts', aiTaskDraftsMock()],
    ['no drafts', []],
    ['a hidden result', null],
  ])('answers a finished request with %s that matches the contract', async (_name, drafts) => {
    server.use(...aiTaskDraftsHandlers(drafts));
    const read = await fetch(`${API}/${AI_REQUEST_MOCK_ID}`);
    const request = AiRequest.parse(await read.json());
    expect(request).toMatchObject({ kind: 'TASKS', status: 'DONE' });
    expect(request.result?.taskDrafts ?? null).toEqual(drafts);
  });
});
