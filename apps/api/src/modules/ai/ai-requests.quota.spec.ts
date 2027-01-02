// UL-539: when `POST /ai/requests` is refused because the shared provider will not answer in time.
import type { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AiDailyRequestsExhaustedResponse,
  AiQuotaExhaustedResponse,
  type AiScope,
  AiTokenBudgetExhaustedResponse,
  CreateAiRequestSchema,
} from '@app/contracts';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { AiGateWaiters } from './ai-gate-waiters.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import type { AiCitationAccess } from './ai-citation-access.js';
import { AI_QUEUE_MAX_WAIT_MS, type AiGateWait, type AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import type { AiScopeAccess } from './ai-scope-access.js';
import { AiTokenBudgetUnavailableError } from './ai-token-budget.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import type { AiModelRest } from './ai-model-rest.js';
import type { ProviderGate, ProviderGateDecision } from './provider-gate.js';

const RESET_AT = Date.parse('2026-12-22T00:00:00Z');

function body(kind: 'CATCHUP' | 'TASKS' = 'CATCHUP') {
  return CreateAiRequestSchema.parse({
    kind,
    scope: {
      type: kind === 'TASKS' ? 'THREAD' : 'CHANNEL',
      workspaceSlug: 'acme',
      channelId: '00000000-0000-7000-8000-000000000001',
      rootMessageId: '00000000-0000-7000-8000-000000000003',
    },
    clientRequestId: '00000000-0000-7000-8000-000000000002',
  });
}

const stored = {
  id: 'request-1',
  kind: 'CATCHUP',
  scope: body().scope,
  question: null,
  priority: 1,
  status: 'DONE',
  result: null,
  errorCode: null,
  createdAt: new Date(0),
  finishedAt: null,
} as unknown as AiRequestRow;

const repository = {
  findByClientRequestId: vi.fn(),
  insertOrFind: vi.fn(),
  cancel: vi.fn(),
  findOwn: vi.fn(),
  findOwnProvider: vi.fn().mockResolvedValue(null),
  queuePosition: vi.fn().mockResolvedValue(1),
  findSpent: vi.fn(),
  findLastReadSeq: vi.fn().mockResolvedValue(0n),
};
const cancelBus = { publish: vi.fn() };
const gate = {
  peek: vi.fn<ProviderGate['peek']>(),
  estimateWaitMs: vi.fn().mockResolvedValue(60_000),
};
const limiter = { consume: vi.fn<RateLimiter['consume']>() };
const queue = { add: vi.fn(), getJob: vi.fn(), remove: vi.fn().mockResolvedValue(1) };
let budget: AiTokenBudgetStub;
const lineShortened = vi.fn();
let service: AiRequestsService;
/** How long the overloaded models rest. */
let restMs = 0;
const build = () =>
  new AiRequestsService(
    repository as unknown as AiRequestsRepository,
    {
      resolve: (_userId: string, { type }: AiScope) =>
        Promise.resolve({
          ...{ workspaceId: 'w', projectId: 'p', channelId: 'c', channelType: 'PUBLIC' },
          rootMessageId: type === 'THREAD' ? 'm' : null,
        }),
    } as unknown as AiScopeAccess,
    { publish: () => undefined } as unknown as RealtimePublisher,
    cancelBus as unknown as AiCancelBus,
    limiter as unknown as RateLimiter,
    settingsStub(),
    queue as unknown as Queue<AiGenerateJob>,
    gate as unknown as ProviderGate,
    {} as AiCitationAccess,
    budget,
    { lineShortened } as unknown as AiGateWaiters,
    { leftMs: () => Promise.resolve(restMs) } as unknown as AiModelRest,
  );

function closed(reason: 'minute' | 'day' | 'cooldown', retryInMs: number): ProviderGateDecision {
  return { allowed: false, reason, retryInMs, resetAt: RESET_AT };
}

beforeEach(() => {
  budget = new AiTokenBudgetStub();
  service = build();
  repository.findByClientRequestId.mockReset().mockResolvedValue(null);
  repository.findSpent.mockReset().mockResolvedValue(null);
  repository.insertOrFind.mockReset().mockResolvedValue({ row: stored, created: true });
  gate.peek.mockReset().mockResolvedValue({ allowed: true });
  limiter.consume.mockReset().mockResolvedValue({ allowed: true });
  queue.add.mockReset().mockResolvedValue(undefined);
  queue.getJob.mockReset().mockResolvedValue(undefined);
});

describe('AiRequestsService.getRequest of a waiting request (UL-869)', () => {
  const read = async () => {
    repository.findOwn.mockResolvedValue({ ...stored, status: 'QUEUED', priority: 5 });
    return (await service.getRequest('request-1', 'user-1')).etaMs;
  };
  const asleep = (gate: AiGateWait) => {
    queue.getJob.mockResolvedValue({ data: { requestId: 'request-1', gate } });
  };

  afterEach(() => {
    restMs = 0;
  });

  it('tells how long the overloaded models rest', async () => {
    expect(await read()).toBe(60_000);
    restMs = 1_200_000;
    expect(await read()).toBe(1_200_000);
  });

  it('tells how long its own job sleeps for them, though one is back', async () => {
    asleep({ key: null, until: Date.now() + 900_000 });
    const etaMs = await read();
    expect(etaMs).toBeGreaterThan(890_000);
    expect(etaMs).toBeLessThanOrEqual(900_000);
  });

  it.each<[string, AiGateWait]>([
    ['that is over', { key: null, until: 1 }],
    ['of an older worker', { key: null }],
    ['for the gate, which has its own estimate', { key: 'chat:shared', until: Date.now() * 2 }],
  ])('leaves the estimate as it is for a sleep %s', async (_name, gate) => {
    asleep(gate);
    expect(await read()).toBe(60_000);
  });

  it('leaves it when the queue does not answer', async () => {
    queue.getJob.mockRejectedValue(new Error('away'));
    expect(await read()).toBe(60_000);
  });
});

describe('AiRequestsService.createRequest and the shared quota', () => {
  it.each([
    ['the day is spent', closed('day', 3_600_000)],
    [
      'the provider pauses longer than a request waits',
      closed('cooldown', AI_QUEUE_MAX_WAIT_MS + 1),
    ],
  ])('refuses a new interactive request when %s', async (_name, decision) => {
    gate.peek.mockResolvedValue(decision);

    const error = (await service.createRequest(body(), 'user-1').catch((e: unknown) => e)) as {
      getStatus: () => number;
      getResponse: () => unknown;
    };

    expect(error.getStatus()).toBe(429);
    expect(AiQuotaExhaustedResponse.parse(error.getResponse())).toMatchObject({
      resetAt: new Date(RESET_AT).toISOString(),
    });
    expect(repository.insertOrFind).not.toHaveBeenCalled();
  });

  it.each([
    ['a short pause', body(), closed('cooldown', AI_QUEUE_MAX_WAIT_MS)],
    ['a full minute', body(), closed('minute', 60_000)],
    ['a draft, which may wait', body('TASKS'), closed('day', 3_600_000)],
  ])('stores the request after %s', async (_name, request, decision) => {
    gate.peek.mockResolvedValue(decision);

    await service.createRequest(request, 'user-1');

    expect(repository.insertOrFind).toHaveBeenCalled();
  });

  it('fails open without Redis', async () => {
    gate.peek.mockRejectedValue(new Error('down'));

    await service.createRequest(body(), 'user-1');

    expect(repository.insertOrFind).toHaveBeenCalledTimes(1);
  });
});

describe('AiRequestsService.createRequest: the spent day and the per-user limit together', () => {
  const overLimit = { allowed: false, retryAfterMs: 5_000 } as const;

  it('refuses for the spent day without counting against the user limit', async () => {
    gate.peek.mockResolvedValue(closed('day', 3_600_000));
    limiter.consume.mockResolvedValue(overLimit);

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      response: { code: 'ai.quota_exhausted' },
    });
    expect(limiter.consume).not.toHaveBeenCalled();
  });

  it('answers a request its twin stored while the day was being checked', async () => {
    // Both sends find nothing; the twin is stored and the day spent before this one looks at it.
    gate.peek.mockImplementation(() => {
      repository.findByClientRequestId.mockResolvedValue({ ...stored, status: 'QUEUED' });
      return Promise.resolve(closed('day', 3_600_000));
    });

    await expect(service.createRequest(body(), 'user-1')).resolves.toMatchObject({
      id: stored.id,
    });

    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.insertOrFind).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('counts a draft on a spent day against the user limit', async () => {
    gate.peek.mockResolvedValue(closed('day', 3_600_000));
    limiter.consume.mockResolvedValue(overLimit);

    await expect(service.createRequest(body('TASKS'), 'user-1')).rejects.toMatchObject({
      response: { code: 'request.rate_limited' },
    });
    expect(repository.insertOrFind).not.toHaveBeenCalled();
  });

  it.each([
    ['on a spent day', closed('day', 3_600_000), { allowed: true as const }],
    ['over the user limit', { allowed: true as const }, overLimit],
    ['with both spent', closed('day', 3_600_000), overLimit],
  ])('answers a repeat %s for free and queues it again', async (_name, decision, limit) => {
    gate.peek.mockResolvedValue(decision);
    limiter.consume.mockResolvedValue(limit);
    repository.findByClientRequestId.mockResolvedValue({ ...stored, status: 'QUEUED' });

    await expect(service.createRequest(body(), 'user-1')).resolves.toMatchObject({
      id: stored.id,
      status: 'QUEUED',
    });

    expect(repository.findByClientRequestId).toHaveBeenCalledTimes(1);
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.insertOrFind).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});

describe('AiRequestsService.createRequest and the token budget (UL-386)', () => {
  const spent = (whose: 'USER' | 'WORKSPACE') =>
    ({
      allowed: false,
      spent: whose,
      limit: 'TOKENS',
      retryAfterMs: 3_600_000,
      resetAt: RESET_AT,
    }) as const;
  /** The id the request reserved under. */
  const reservedId = () => budget.reserved[0]!.id;

  it('reserves a full prompt and a full answer of its kind, under the id of its row', async () => {
    await service.createRequest(body(), 'user-1');
    await service.createRequest(body('TASKS'), 'user-1');

    expect(budget.reserved).toEqual([
      {
        id: expect.any(String) as string,
        userId: 'user-1',
        workspaceId: 'w',
        tokens: 10_000,
        perUserPerDay: 300_000,
        perWorkspacePerDay: 3_000_000,
      },
      expect.objectContaining({ tokens: 13_000 }),
    ]);
    expect(repository.insertOrFind).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: reservedId() }),
    );
    expect(budget.calls).toEqual([]);
  });

  it.each([
    ['USER', 'ai.token_budget_exhausted'],
    ['WORKSPACE', 'ai.workspace_token_budget_exhausted'],
  ] as const)('refuses when the budget of the %s is spent', async (whose, code) => {
    budget.decision = spent(whose);

    const error = (await service.createRequest(body(), 'user-1').catch((e: unknown) => e)) as {
      getStatus: () => number;
      getResponse: () => unknown;
    };

    expect(error.getStatus()).toBe(429);
    expect(AiTokenBudgetExhaustedResponse.parse(error.getResponse())).toMatchObject({
      code,
      retryAfterMs: 3_600_000,
      resetAt: new Date(RESET_AT).toISOString(),
    });
    // It must not count against the user's request limit either.
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.insertOrFind).not.toHaveBeenCalled();
  });

  it('applies to work nobody waits for as well', async () => {
    gate.peek.mockResolvedValue(closed('day', 1));
    budget.decision = spent('USER');

    await expect(service.createRequest(body('TASKS'), 'user-1')).rejects.toMatchObject({
      response: { code: 'ai.token_budget_exhausted' },
    });
  });

  it('answers a request its twin stored while the budget was being checked', async () => {
    budget.decision = spent('USER');
    repository.findByClientRequestId.mockResolvedValueOnce(null).mockResolvedValue(stored);

    await expect(service.createRequest(body(), 'user-1')).resolves.toMatchObject({
      id: 'request-1',
    });
    expect(repository.insertOrFind).not.toHaveBeenCalled();
  });

  it('answers a repeated send without asking the budget', async () => {
    budget.decision = spent('USER');
    repository.findByClientRequestId.mockResolvedValue(stored);

    await service.createRequest(body(), 'user-1');

    expect(budget.reserved).toEqual([]);
    expect(budget.calls).toEqual([]);
  });

  it('refuses without Redis, and gives back what may have been reserved', async () => {
    budget.decision = new AiTokenBudgetUnavailableError();

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      status: 503,
      response: { code: 'service.unavailable' },
    });
    expect(repository.insertOrFind).not.toHaveBeenCalled();
    expect(budget.calls).toEqual([`release ${reservedId()}`]);
  });

  it.each([
    [
      'the user is over their request limit',
      () => limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 5_000 }),
    ],
    [
      'the row cannot be stored',
      () => repository.insertOrFind.mockRejectedValue(new Error('database is away')),
    ],
  ])('gives the reservation back when %s', async (_name, arrange) => {
    arrange();

    await expect(service.createRequest(body(), 'user-1')).rejects.toBeDefined();

    expect(budget.calls).toEqual([`release ${reservedId()}`]);
  });

  it.each([
    [
      'was stored before the error',
      () => repository.findSpent.mockResolvedValue({ status: 'QUEUED', tokensIn: 0, tokensOut: 0 }),
    ],
    [
      'may have been stored',
      () => repository.findSpent.mockRejectedValue(new Error('database is away')),
    ],
  ])('keeps the reservation of a row that %s', async (_name, arrange) => {
    const lost = new Error('the read after the insert failed');
    repository.insertOrFind.mockRejectedValue(lost);
    arrange();

    await expect(service.createRequest(body(), 'user-1')).rejects.toBe(lost);

    expect(repository.findSpent).toHaveBeenCalledWith(reservedId());
    expect(budget.calls).toEqual([]);
  });

  it('gives its own reservation back when the insert finds the row of its twin', async () => {
    repository.insertOrFind.mockResolvedValue({ row: stored, created: false });

    await service.createRequest(body(), 'user-1');

    expect(budget.calls).toEqual([`release ${reservedId()}`]);
  });

  it('keeps the reservation of a stored request that could not be queued', async () => {
    repository.insertOrFind.mockResolvedValue({
      row: { ...stored, status: 'QUEUED' },
      created: true,
    });
    queue.add.mockRejectedValue(new Error('redis is away'));

    await expect(service.createRequest(body(), 'user-1')).rejects.toBeDefined();

    expect(budget.calls).toEqual([]);
  });
});

describe('AiRequestsService.createRequest and the daily number of requests (UL-1074)', () => {
  const reached = (whose: 'USER' | 'WORKSPACE') =>
    ({
      allowed: false,
      spent: whose,
      limit: 'REQUESTS',
      retryAfterMs: 3_600_000,
      resetAt: RESET_AT,
    }) as const;

  it('counts a request against the numbers of the system setting', async () => {
    await service.createRequest(body(), 'user-1');

    expect(budget.requestLimits).toEqual([{ perUserPerDay: 50, perWorkspacePerDay: 500 }]);
    expect(budget.calls).toEqual([]);
  });

  it.each([
    ['USER', 'ai.daily_requests_exhausted'],
    ['WORKSPACE', 'ai.workspace_daily_requests_exhausted'],
  ] as const)('refuses when the number of the %s is reached', async (whose, code) => {
    budget.decision = reached(whose);

    const error = (await service.createRequest(body(), 'user-1').catch((e: unknown) => e)) as {
      getStatus: () => number;
      getResponse: () => unknown;
    };

    expect(error.getStatus()).toBe(429);
    expect(AiDailyRequestsExhaustedResponse.parse(error.getResponse())).toMatchObject({
      code,
      retryAfterMs: 3_600_000,
      resetAt: new Date(RESET_AT).toISOString(),
    });
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.insertOrFind).not.toHaveBeenCalled();
    expect(budget.calls).toEqual([]);
  });

  it('names the shared day first, and counts nothing then', async () => {
    gate.peek.mockResolvedValue(closed('day', 3_600_000));
    budget.decision = reached('USER');

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      response: { code: 'ai.quota_exhausted' },
    });
    expect(budget.reserved).toEqual([]);
  });

  it.each([
    ['stored before', () => repository.findByClientRequestId.mockResolvedValue(stored)],
    [
      'stored by its twin meanwhile',
      () => repository.findByClientRequestId.mockResolvedValueOnce(null).mockResolvedValue(stored),
    ],
  ])('answers a request %s, also at the limit', async (_name, arrange) => {
    budget.decision = reached('USER');
    arrange();

    await expect(service.createRequest(body(), 'user-1')).resolves.toMatchObject({
      id: 'request-1',
    });
    expect(repository.insertOrFind).not.toHaveBeenCalled();
  });
});

describe('AiRequestsService.cancelRequest and the token budget (UL-386)', () => {
  beforeEach(() => void lineShortened.mockClear());
  const cancelled = { ...stored, status: 'CANCELLED' } as AiRequestRow;

  it('settles a request cancelled in the queue with what an earlier attempt spent', async () => {
    repository.cancel.mockResolvedValue('QUEUED');
    repository.findOwn.mockResolvedValue(cancelled);
    repository.findSpent.mockResolvedValue({ status: 'CANCELLED', tokensIn: 20, tokensOut: 1 });

    await service.cancelRequest('request-1', 'user-1');

    expect(budget.calls).toEqual(['settle request-1 21']);
    expect(lineShortened).toHaveBeenCalledTimes(1);
  });

  it('leaves a RUNNING one to its run', async () => {
    repository.cancel.mockResolvedValue('RUNNING');
    repository.findOwn.mockResolvedValue(cancelled);

    await service.cancelRequest('request-1', 'user-1');

    expect(cancelBus.publish).toHaveBeenCalled();
    expect(budget.calls).toEqual([]);
    expect(lineShortened).not.toHaveBeenCalled();
  });
});
