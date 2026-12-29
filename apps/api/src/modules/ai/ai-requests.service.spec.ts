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
import type { AiCitationAccess } from './ai-citation-access.js';
import type { AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository, NewAiRequest } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import type { AiScopeAccess, ResolvedAiScope } from './ai-scope-access.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import type { ProviderGate } from './provider-gate.js';

function setup(settings = settingsStub()) {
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
    findOwn: (id: string) =>
      Promise.resolve([...rows.values()].find((row) => row.id === id) ?? null),
    findByClientRequestId: (_userId: string, key: string) => Promise.resolve(rows.get(key) ?? null),
  } as unknown as AiRequestsRepository;
  const resolve = vi.fn((): Promise<ResolvedAiScope> =>
    Promise.resolve({ workspaceId: 'w', projectId: null, channelId: 'c', rootMessageId: null }),
  );
  const canStillRead = vi.fn<AiScopeAccess['canStillRead']>().mockResolvedValue(true);
  const forReader = vi.fn<AiCitationAccess['forReader']>();
  const consume = vi.fn((buckets: readonly RateLimitBucket[]) => {
    const [bucket] = buckets;
    const key = `${bucket!.scope}:${bucket!.subject}`;
    const count = hits.get(key) ?? 0;
    if (count >= bucket!.limit) return Promise.resolve({ allowed: false, retryAfterMs: 5_000 });
    hits.set(key, count + 1);
    return Promise.resolve({ allowed: true, retryAfterMs: 0 });
  });
  const add = vi.fn();
  const peek = vi.fn().mockResolvedValue({ allowed: true });
  const budget = new AiTokenBudgetStub();
  const service = new AiRequestsService(
    repository,
    { resolve, canStillRead } as unknown as AiScopeAccess,
    {} as RealtimePublisher,
    {} as AiCancelBus,
    { consume } as unknown as RateLimiter,
    settings,
    { add } as unknown as Queue<AiGenerateJob>,
    { peek } as unknown as ProviderGate,
    { forReader } as unknown as AiCitationAccess,
    budget,
  );
  return {
    service,
    resolve,
    consume,
    insertOrFind,
    forReader,
    canStillRead,
    rows,
    add,
    peek,
    budget,
  };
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

describe('AiRequestsService.createRequest and the switch ai.enabled (UL-868)', () => {
  it('refuses a new request when the switch is off, spending and storing nothing', async () => {
    const { service, consume, insertOrFind, add, peek } = setup(
      settingsStub({ 'ai.enabled': false }),
    );

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      status: 503,
      response: { code: 'ai.disabled' },
    });
    expect(peek).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(insertOrFind).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('still answers a retry of a stored request, and 404 for a scope out of sight', async () => {
    let enabled = true;
    const settings = settingsStub();
    const get = settings.get.bind(settings);
    settings.get = ((key: Parameters<typeof get>[0]) =>
      key === 'ai.enabled' ? enabled : get(key)) as typeof settings.get;
    const { service, resolve } = setup(settings);
    const input = body();
    const stored = await service.createRequest(input, 'user-1');
    enabled = false;

    await expect(service.createRequest(input, 'user-1')).resolves.toEqual(stored);
    resolve.mockRejectedValueOnce(apiError(404, 'channel.not_found'));
    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('AiRequestsService: task drafts (UL-409)', () => {
  function tasksBody(): CreateAiRequest {
    return CreateAiRequestSchema.parse({
      ...body(),
      kind: 'TASKS',
      scope: {
        type: 'THREAD',
        workspaceSlug: 'team',
        channelId: randomUUID(),
        rootMessageId: randomUUID(),
      },
    });
  }
  const thread = { workspaceId: 'w', projectId: 'p', channelId: 'c', rootMessageId: 'm' };

  it.each([
    ['a thread outside a project', { ...thread, projectId: null }],
    ['a channel', { ...thread, rootMessageId: null }],
    ['a project', { ...thread, channelId: null, rootMessageId: null }],
  ])('refuses %s before the limits, storing nothing', async (_name, scope) => {
    const { service, resolve, consume, insertOrFind } = setup();
    resolve.mockResolvedValue(scope);

    await expect(service.createRequest(tasksBody(), 'user-1')).rejects.toMatchObject({
      status: 400,
      response: { code: 'validation.failed', issues: [{ path: 'scope' }] },
    });
    expect(consume).not.toHaveBeenCalled();
    expect(insertOrFind).not.toHaveBeenCalled();
  });

  it('takes a thread of a project channel, and any scope for another kind', async () => {
    const { service, resolve, insertOrFind } = setup();
    await service.createRequest(body(), 'user-1');
    resolve.mockResolvedValue(thread);
    await service.createRequest(tasksBody(), 'user-1');

    expect(insertOrFind).toHaveBeenCalledTimes(2);
  });

  it('answers a stored result with its citations checked for the author', async () => {
    const { service, forReader, rows } = setup();
    const input = body();
    await service.createRequest(input, 'user-1');
    const stored = { n: 1, sourceType: 'MESSAGE', sourceId: randomUUID() } as const;
    rows.get(input.clientRequestId)!.result = {
      text: 'Launch.',
      sufficient: true,
      citations: [{ ...stored, state: 'NO_ACCESS' }],
    };
    forReader.mockResolvedValue([{ ...stored, state: 'DELETED' }]);

    const answer = await service.createRequest(input, 'user-1');

    expect(forReader).toHaveBeenCalledWith('user-1', [{ ...stored, state: 'NO_ACCESS' }]);
    expect(answer.result?.citations).toEqual([{ ...stored, state: 'DELETED' }]);
  });

  it('hides the whole result, cited or not, while the author cannot read the scope', async () => {
    const { service, forReader, canStillRead, rows } = setup();
    const input = body();
    const { id } = await service.createRequest(input, 'user-1');
    const result = { text: 'Launch.', sufficient: true, citations: [], taskDrafts: [] };
    rows.get(input.clientRequestId)!.result = result;
    forReader.mockResolvedValue([]);
    canStillRead.mockResolvedValue(false);

    for (const answer of [
      await service.getRequest(id, 'user-1'),
      await service.createRequest(input, 'user-1'),
    ]) {
      expect(answer).toMatchObject({ status: 'DONE', result: null });
    }
    expect(forReader).not.toHaveBeenCalled();

    canStillRead.mockResolvedValue(true);
    expect((await service.getRequest(id, 'user-1')).result).toEqual(result);
  });
});
