import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { type CreateAiRequest, CreateAiRequestSchema } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import type { RateLimitBucket } from '../../core/rate-limit/rate-limit.store.js';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import type { AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository, NewAiRequest } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import type { AiScopeAccess } from './ai-scope-access.js';
import type { ProviderGate } from './provider-gate.js';

function setup() {
  const rows = new Map<string, AiRequestRow>();
  const hits = new Map<string, number>();
  const insertOrFind = vi.fn((input: NewAiRequest) => {
    // Not QUEUED, so the queue stays out of these tests.
    const row = {
      ...input,
      id: randomUUID(),
      status: 'DONE',
      result: null,
      errorCode: null,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
    } as unknown as AiRequestRow;
    rows.set(input.clientRequestId, row);
    return Promise.resolve({ row, created: true });
  });
  const repository = {
    insertOrFind,
    findByClientRequestId: (_userId: string, key: string) => Promise.resolve(rows.get(key) ?? null),
  } as unknown as AiRequestsRepository;
  const resolve = vi.fn(() =>
    Promise.resolve({ workspaceId: 'w', projectId: null, channelId: 'c', rootMessageId: null }),
  );
  const consume = vi.fn((buckets: readonly RateLimitBucket[]) => {
    const [bucket] = buckets;
    const key = `${bucket!.scope}:${bucket!.subject}`;
    const count = hits.get(key) ?? 0;
    if (count >= bucket!.limit) return Promise.resolve({ allowed: false, retryAfterMs: 5_000 });
    hits.set(key, count + 1);
    return Promise.resolve({ allowed: true, retryAfterMs: 0 });
  });
  const service = new AiRequestsService(
    repository,
    { resolve } as unknown as AiScopeAccess,
    {} as RealtimePublisher,
    {} as AiCancelBus,
    { consume } as unknown as RateLimiter,
    settingsStub(),
    {} as Queue<AiGenerateJob>,
    { peek: () => Promise.resolve({ allowed: true }) } as unknown as ProviderGate,
  );
  return { service, resolve, consume, insertOrFind };
}

function body(): CreateAiRequest {
  return CreateAiRequestSchema.parse({
    kind: 'CATCHUP',
    scope: { type: 'CHANNEL', workspaceSlug: 'team', channelId: randomUUID() },
    clientRequestId: randomUUID(),
  });
}

describe('AiRequestsService.createRequest limit (UL-385)', () => {
  it('lets 10 requests of a user through and refuses the 11th with retryAfterMs', async () => {
    const { service, consume, insertOrFind } = setup();
    for (let i = 0; i < 10; i += 1) await service.createRequest(body(), 'user-1');

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      status: 429,
      response: { code: 'request.rate_limited', retryAfterMs: 5_000 },
    });
    expect(insertOrFind).toHaveBeenCalledTimes(10);
    expect(consume).toHaveBeenLastCalledWith([
      { scope: 'ai:request:600000', subject: 'user-1', limit: 10, windowMs: 600_000 },
    ]);
    await expect(service.createRequest(body(), 'user-2')).resolves.toBeDefined();
  });

  it('answers a retry of a stored request over the limit without counting it', async () => {
    const { service, consume, insertOrFind } = setup();
    const input = body();
    const stored = await service.createRequest(input, 'user-1');
    for (let i = 1; i < 10; i += 1) await service.createRequest(body(), 'user-1');
    consume.mockClear();
    insertOrFind.mockClear();

    await expect(service.createRequest(input, 'user-1')).resolves.toEqual(stored);
    expect(consume).not.toHaveBeenCalled();
    expect(insertOrFind).not.toHaveBeenCalled();
  });

  it('spends nothing on a refused scope', async () => {
    const { service, resolve, consume } = setup();
    resolve.mockRejectedValueOnce(apiError(404, 'channel.not_found'));

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({ status: 404 });
    expect(consume).not.toHaveBeenCalled();
  });
});
