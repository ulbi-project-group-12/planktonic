import { describe, expect, it } from 'vitest';
import {
  AI_QUESTION_MAX_LENGTH,
  AI_REQUEST_ERROR_CODES,
  AI_TASK_DRAFTS_MAX,
  AiCitation,
  AiDailyRequestsExhaustedResponse,
  AiQuotaExhaustedResponse,
  AiRequest,
  AiResult,
  AiScope,
  AiStatus,
  AiTaskDraftSchema,
  AiTokenBudgetExhaustedResponse,
  CreateAiRequestSchema,
  isAiTerminalStatus,
} from './ai.js';
import { ERROR_MESSAGES } from './errors.js';
import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from './task.js';
import { AI_DELTA_EVENT, AI_STATUS_EVENT, SERVER_TO_CLIENT_EVENT_SCHEMAS } from './realtime.js';

const REQUEST_ID = '00000000-0000-7000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-7000-8000-000000000002';
const SOURCE_ID = '00000000-0000-7000-8000-000000000003';
const CLIENT_REQUEST_ID = '00000000-0000-4000-8000-000000000004';

const channelScope = { type: 'CHANNEL', workspaceSlug: 'alpha-team', channelId: CHANNEL_ID };

describe('AiScope', () => {
  it.each([
    { type: 'WORKSPACE', workspaceSlug: 'alpha-team' },
    { type: 'PROJECT', workspaceSlug: 'alpha-team', projectKey: 'WEB' },
    channelScope,
    { ...channelScope, type: 'THREAD', rootMessageId: SOURCE_ID },
  ])('accepts a $type scope', (scope) => {
    expect(AiScope.safeParse(scope).success).toBe(true);
  });

  it('refuses an unknown type, a bad id and a thread without its root', () => {
    expect(AiScope.safeParse({ ...channelScope, type: 'DM' }).success).toBe(false);
    expect(AiScope.safeParse({ ...channelScope, channelId: 'general' }).success).toBe(false);
    expect(AiScope.safeParse({ ...channelScope, type: 'THREAD' }).success).toBe(false);
  });
});

describe('CreateAiRequestSchema', () => {
  const catchup = { kind: 'CATCHUP', scope: channelScope, clientRequestId: CLIENT_REQUEST_ID };

  it('accepts a catch-up without a question and a QA with one, trimmed', () => {
    expect(CreateAiRequestSchema.parse(catchup)).toEqual(catchup);
    // A generated client may send null for an unset optional field.
    expect(CreateAiRequestSchema.safeParse({ ...catchup, question: null }).success).toBe(true);
    expect(
      CreateAiRequestSchema.parse({ ...catchup, kind: 'QA', question: '  When is the launch? ' })
        .question,
    ).toBe('When is the launch?');
  });

  it('needs a question for QA and refuses one for any other kind', () => {
    expect(
      CreateAiRequestSchema.safeParse({ ...catchup, kind: 'QA', question: null }).success,
    ).toBe(false);
    const missing = CreateAiRequestSchema.safeParse({ ...catchup, kind: 'QA' });
    expect(missing.error?.issues).toMatchObject([
      { path: ['question'], params: { code: 'validation.required' } },
    ]);
    const extra = CreateAiRequestSchema.safeParse({ ...catchup, question: 'Why?' });
    expect(extra.error?.issues).toMatchObject([{ path: ['question'] }]);
  });

  it('takes a position for a catch-up only, as digits a bigint holds (UL-405)', () => {
    const at = (afterSeq: unknown) => CreateAiRequestSchema.safeParse({ ...catchup, afterSeq });
    for (const afterSeq of ['0', '120', '9223372036854775807']) {
      expect(at(afterSeq).data?.afterSeq).toBe(afterSeq);
    }
    // A generated client may send null for an unset optional field.
    expect(at(null).success).toBe(true);
    for (const afterSeq of [120, '', '-1', '01', '1e3', ' 1', '9223372036854775808']) {
      expect(at(afterSeq).success, String(afterSeq)).toBe(false);
    }
    const other = { ...catchup, kind: 'WEEKLY' };
    expect(CreateAiRequestSchema.safeParse({ ...other, afterSeq: null }).success).toBe(true);
    expect(
      CreateAiRequestSchema.safeParse({ ...other, afterSeq: '120' }).error?.issues,
    ).toMatchObject([{ path: ['afterSeq'], params: { code: 'validation.invalid_format' } }]);
  });

  it('limits the question and needs a client request id', () => {
    const qa = { ...catchup, kind: 'QA' };
    expect(CreateAiRequestSchema.safeParse({ ...qa, question: '   ' }).success).toBe(false);
    expect(
      CreateAiRequestSchema.safeParse({ ...qa, question: 'x'.repeat(AI_QUESTION_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);
    expect(CreateAiRequestSchema.safeParse({ ...qa, question: 'a\u0000b' }).success).toBe(false);
    expect(
      CreateAiRequestSchema.safeParse({ ...qa, question: 'Why?', clientRequestId: undefined })
        .success,
    ).toBe(false);
  });
});

describe('AiCitation', () => {
  const base = { n: 1, sourceType: 'MESSAGE', sourceId: SOURCE_ID };

  it('gives an available source a link and an excerpt', () => {
    const citation = { ...base, state: 'AVAILABLE', url: '/workspaces/a/channels/b', text: 'Hi' };
    expect(AiCitation.parse(citation)).toEqual(citation);
    for (const url of ['https://evil.example', '//evil.example/path', '/\\evil.example/path']) {
      expect(AiCitation.safeParse({ ...citation, url }).success, url).toBe(false);
    }
  });

  it('carries no link or text for a deleted or forbidden source', () => {
    for (const state of ['DELETED', 'NO_ACCESS'] as const) {
      const parsed = AiCitation.parse({ ...base, state, url: '/leak', text: 'secret' });
      expect(parsed).toEqual({ ...base, state });
      expect(parsed).not.toHaveProperty('url');
      expect(parsed).not.toHaveProperty('text');
    }
  });

  it('names every available source, and a closed one only where the api stores it', () => {
    const unnamed = { n: 1, sourceType: 'MESSAGE' };
    const open = { state: 'AVAILABLE', url: '/workspaces/a/channels/b', text: 'Hi' };
    expect(AiCitation.safeParse({ ...unnamed, ...open }).success).toBe(false);
    for (const state of ['DELETED', 'NO_ACCESS'] as const) {
      expect(AiCitation.parse({ ...unnamed, state })).toEqual({ ...unnamed, state });
      // A stored pointer that loses its id could never be resolved again.
      expect(AiCitation.parse({ ...base, state })).toEqual({ ...base, state });
    }
  });

  it('numbers sources from 1', () => {
    expect(AiCitation.safeParse({ ...base, n: 0, state: 'DELETED' }).success).toBe(false);
  });
});

describe('AiResult task drafts (UL-409)', () => {
  const draft = { title: 'Move the launch', description: '', assigneeId: SOURCE_ID };
  const result = { text: 'Launch plan.', sufficient: true, citations: [] };

  it('stays valid without drafts, as every other kind stores it', () => {
    expect(AiResult.parse(result)).toEqual(result);
    expect(AiResult.parse({ ...result, taskDrafts: [] }).taskDrafts).toEqual([]);
  });

  it(`accepts up to ${String(AI_TASK_DRAFTS_MAX)} drafts`, () => {
    const drafts = (length: number) => ({
      ...result,
      taskDrafts: Array.from({ length }, () => draft),
    });
    expect(AiResult.safeParse(drafts(AI_TASK_DRAFTS_MAX)).success).toBe(true);
    expect(AiResult.safeParse(drafts(AI_TASK_DRAFTS_MAX + 1)).success).toBe(false);
  });

  it('holds a draft to the rules of a task', () => {
    const valid = (change: object) => AiTaskDraftSchema.safeParse({ ...draft, ...change }).success;
    expect(valid({ assigneeId: null })).toBe(true);
    expect(valid({ assigneeId: undefined })).toBe(false);
    expect(valid({ assigneeId: 'Anna' })).toBe(false);
    expect(valid({ title: ' ' })).toBe(false);
    expect(valid({ title: 'x'.repeat(TASK_TITLE_MAX_LENGTH + 1) })).toBe(false);
    expect(valid({ description: 'x'.repeat(TASK_DESCRIPTION_MAX_LENGTH + 1) })).toBe(false);
  });
});

describe('AiResult of a catch-up (UL-405)', () => {
  const result = { text: '- Launch moved [1]', sufficient: true, citations: [] };
  const catchup = { afterSeq: '0', toSeq: '340', missed: 340, covered: 60 };

  it('says what it covers, and stays valid without it', () => {
    expect(AiResult.parse({ ...result, catchup })).toEqual({ ...result, catchup });
    expect(AiResult.parse(result)).toEqual(result);
  });

  it('refuses a position that is a number and a count below 0', () => {
    for (const change of [{ toSeq: 340 }, { missed: -1 }, { covered: 1.5 }]) {
      expect(AiResult.safeParse({ ...result, catchup: { ...catchup, ...change } }).success).toBe(
        false,
      );
    }
  });
});

describe('AiRequest', () => {
  const queued = {
    id: REQUEST_ID,
    kind: 'CATCHUP',
    scope: channelScope,
    question: null,
    status: 'QUEUED',
    position: 3,
    etaMs: 45_000,
    result: null,
    error: null,
    createdAt: '2026-12-09T10:00:00.000Z',
    finishedAt: null,
  };

  it('accepts a queued request with or without a known position and wait', () => {
    expect(AiRequest.parse(queued)).toEqual(queued);
    expect(AiRequest.safeParse({ ...queued, position: null, etaMs: undefined }).success).toBe(true);
  });

  it('names the position of a catch-up', () => {
    expect(AiRequest.parse({ ...queued, afterSeq: '0' }).afterSeq).toBe('0');
  });

  it('accepts a finished request with its result or error', () => {
    const finished = { ...queued, position: null, finishedAt: '2026-12-09T10:00:05.000Z' };
    const done = {
      ...finished,
      status: 'DONE',
      result: { text: 'Launch moved [1].', sufficient: true, citations: [] },
    };
    expect(AiRequest.safeParse(done).success).toBe(true);
    const error = {
      ...finished,
      status: 'ERROR',
      error: { code: 'ai.queue_timeout', message: ERROR_MESSAGES['ai.queue_timeout'] },
    };
    expect(AiRequest.safeParse(error).success).toBe(true);
  });

  it('accepts a request that ended because AI is switched off', () => {
    const error = { code: 'ai.disabled', message: ERROR_MESSAGES['ai.disabled'] };
    const request = {
      ...queued,
      status: 'ERROR',
      position: null,
      etaMs: undefined,
      finishedAt: '2026-12-09T10:00:05.000Z',
      error,
    };
    expect(AiRequest.parse(request)).toMatchObject({ status: 'ERROR', error });
  });

  it('refuses a position below 1 and an error code that is not an AI error', () => {
    expect(AiRequest.safeParse({ ...queued, position: 0 }).success).toBe(false);
    const error = { code: 'workspace.not_found', message: 'x' };
    expect(AiRequest.safeParse({ ...queued, status: 'ERROR', error }).success).toBe(false);
  });
});

describe('isAiTerminalStatus', () => {
  it('marks DONE, ERROR and CANCELLED as terminal', () => {
    expect(AiStatus.options.filter(isAiTerminalStatus)).toEqual(['DONE', 'ERROR', 'CANCELLED']);
  });
});

describe('AI error codes', () => {
  it('are all in the error catalogue', () => {
    for (const code of [
      ...AI_REQUEST_ERROR_CODES,
      'ai.request_not_found',
      'ai.request_already_finished',
      'ai.quota_exhausted',
    ]) {
      expect(ERROR_MESSAGES).toHaveProperty([code]);
    }
  });
});

describe('AiQuotaExhaustedResponse', () => {
  const body = {
    statusCode: 429,
    code: 'ai.quota_exhausted',
    message: 'The daily AI limit is reached',
    error: 'Too Many Requests',
    retryAfterMs: 3_600_000,
    resetAt: '2026-12-10T00:00:00.000Z',
  };

  it('carries the wait and the reset time', () => {
    expect(AiQuotaExhaustedResponse.parse(body)).toEqual(body);
    expect(AiQuotaExhaustedResponse.safeParse({ ...body, resetAt: undefined }).success).toBe(false);
    expect(
      AiQuotaExhaustedResponse.safeParse({ ...body, code: 'request.rate_limited' }).success,
    ).toBe(false);
  });
});

describe('AiTokenBudgetExhaustedResponse', () => {
  const body = {
    statusCode: 429,
    message: 'Your AI budget for today is spent',
    error: 'Too Many Requests',
    retryAfterMs: 3_600_000,
    resetAt: '2026-12-10T00:00:00.000Z',
  };

  it('tells the own budget from the one of the workspace, and both from the quota', () => {
    for (const code of ['ai.token_budget_exhausted', 'ai.workspace_token_budget_exhausted']) {
      expect(AiTokenBudgetExhaustedResponse.parse({ ...body, code })).toEqual({ ...body, code });
      expect(AiQuotaExhaustedResponse.safeParse({ ...body, code }).success).toBe(false);
    }
    const quota = { ...body, code: 'ai.quota_exhausted' };
    expect(AiTokenBudgetExhaustedResponse.safeParse(quota).success).toBe(false);
  });

  it('tells the number of requests from the tokens (UL-1074)', () => {
    for (const code of ['ai.daily_requests_exhausted', 'ai.workspace_daily_requests_exhausted']) {
      expect(AiDailyRequestsExhaustedResponse.parse({ ...body, code })).toEqual({ ...body, code });
      expect(AiTokenBudgetExhaustedResponse.safeParse({ ...body, code }).success).toBe(false);
      expect(ERROR_MESSAGES).toHaveProperty([code]);
    }
    const tokens = { ...body, code: 'ai.token_budget_exhausted' };
    expect(AiDailyRequestsExhaustedResponse.safeParse(tokens).success).toBe(false);
  });
});

describe('ai socket events', () => {
  it('parses ai:status and ai:delta with their schemas', () => {
    const status = { requestId: REQUEST_ID, status: 'QUEUED', position: null, error: null };
    expect(SERVER_TO_CLIENT_EVENT_SCHEMAS[AI_STATUS_EVENT].parse(status)).toEqual(status);
    expect(
      SERVER_TO_CLIENT_EVENT_SCHEMAS[AI_STATUS_EVENT].safeParse({ ...status, status: 'PAUSED' })
        .success,
    ).toBe(false);

    const delta = { requestId: REQUEST_ID, index: 0, text: 'Launch' };
    expect(SERVER_TO_CLIENT_EVENT_SCHEMAS[AI_DELTA_EVENT].parse(delta)).toEqual(delta);
    expect(
      SERVER_TO_CLIENT_EVENT_SCHEMAS[AI_DELTA_EVENT].safeParse({ ...delta, index: -1 }).success,
    ).toBe(false);
  });
});
