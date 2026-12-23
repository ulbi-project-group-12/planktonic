// UL-539: when `POST /ai/requests` is refused because the shared provider will not answer in time.
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiQuotaExhaustedResponse, CreateAiRequestSchema } from '@app/contracts';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import type { AiCitationAccess } from './ai-citation-access.js';
import { AI_QUEUE_MAX_WAIT_MS, type AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import type { AiScopeAccess } from './ai-scope-access.js';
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
};
const gate = { peek: vi.fn<ProviderGate['peek']>() };
const limiter = { consume: vi.fn<RateLimiter['consume']>() };
const queue = { add: vi.fn(), getJob: vi.fn() };
const service = new AiRequestsService(
  repository as unknown as AiRequestsRepository,
  {
    resolve: () => Promise.resolve({ projectId: 'p', rootMessageId: 'm' }),
  } as unknown as AiScopeAccess,
  {} as RealtimePublisher,
  {} as AiCancelBus,
  limiter as unknown as RateLimiter,
  settingsStub(),
  queue as unknown as Queue<AiGenerateJob>,
  gate as unknown as ProviderGate,
  {} as AiCitationAccess,
);

function closed(reason: 'minute' | 'day' | 'cooldown', retryInMs: number): ProviderGateDecision {
  return { allowed: false, reason, retryInMs, resetAt: RESET_AT };
}

beforeEach(() => {
  repository.findByClientRequestId.mockReset().mockResolvedValue(null);
  repository.insertOrFind.mockReset().mockResolvedValue({ row: stored, created: true });
  gate.peek.mockReset();
  limiter.consume.mockReset().mockResolvedValue({ allowed: true });
  queue.add.mockReset().mockResolvedValue(undefined);
  queue.getJob.mockReset().mockResolvedValue(undefined);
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
