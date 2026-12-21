// UL-539: when `POST /ai/requests` is refused because the shared provider will not answer in time.
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiQuotaExhaustedResponse, CreateAiRequestSchema } from '@app/contracts';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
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
      type: 'CHANNEL',
      workspaceSlug: 'acme',
      channelId: '00000000-0000-7000-8000-000000000001',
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
const service = new AiRequestsService(
  repository as unknown as AiRequestsRepository,
  { resolve: () => Promise.resolve({}) } as unknown as AiScopeAccess,
  {} as RealtimePublisher,
  {} as AiCancelBus,
  {} as Queue<AiGenerateJob>,
  gate as unknown as ProviderGate,
);

function closed(reason: 'minute' | 'day' | 'cooldown', retryInMs: number): ProviderGateDecision {
  return { allowed: false, reason, retryInMs, resetAt: RESET_AT };
}

beforeEach(() => {
  repository.findByClientRequestId.mockReset().mockResolvedValue(null);
  repository.insertOrFind.mockReset().mockResolvedValue({ row: stored, created: true });
  gate.peek.mockReset();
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

  it('answers a retry of a stored request, and fails open without Redis', async () => {
    gate.peek.mockResolvedValue(closed('day', 3_600_000));
    repository.findByClientRequestId.mockResolvedValue(stored);
    await service.createRequest(body(), 'user-1');

    gate.peek.mockRejectedValue(new Error('down'));
    repository.findByClientRequestId.mockResolvedValue(null);
    await service.createRequest(body(), 'user-1');

    expect(repository.insertOrFind).toHaveBeenCalledTimes(2);
  });
});
