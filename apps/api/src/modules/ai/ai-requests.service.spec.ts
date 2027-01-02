import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  errorMessage,
  AiResult,
  type CreateAiRequest,
  CreateAiRequestSchema,
} from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import type { RateLimitBucket } from '../../core/rate-limit/rate-limit.store.js';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { AiGateWaiters } from './ai-gate-waiters.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import type { AiCitationAccess } from './ai-citation-access.js';
import type { AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository, NewAiRequest } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import { storedAnswer } from './ai-stored-answer.js';
import type { AiScopeAccess, AskedAiScope } from './ai-scope-access.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import { noModelRests } from './ai-model-rest.testing.js';
import type { ProviderGate } from './provider-gate.js';

const CHANNEL: AskedAiScope = {
  workspaceId: 'w',
  projectId: null,
  channelId: 'c',
  rootMessageId: null,
  channelType: 'PUBLIC',
};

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
  const findLastReadSeq = vi.fn<AiRequestsRepository['findLastReadSeq']>().mockResolvedValue(0n);
  const listOpenIdsOf = vi.fn<AiRequestsRepository['listOpenIdsOf']>().mockResolvedValue([]);
  const repository = {
    insertOrFind,
    listOpenIdsOf,
    findLastReadSeq,
    findOwnProvider: () => Promise.resolve(null),
    findOwn: (id: string) =>
      Promise.resolve([...rows.values()].find((row) => row.id === id) ?? null),
    findByClientRequestId: (_userId: string, key: string) => Promise.resolve(rows.get(key) ?? null),
  } as unknown as AiRequestsRepository;
  const resolve = vi.fn((): Promise<AskedAiScope> => Promise.resolve(CHANNEL));
  const canStillRead = vi.fn<AiScopeAccess['canStillRead']>().mockResolvedValue(true);
  const readable = { channelIds: new Set(['c1', 'c2']), projectIds: new Set<string>() };
  const listReadable = vi.fn<AiScopeAccess['listReadable']>().mockResolvedValue(readable);
  const stateOf = vi.fn<AiScopeAccess['stateOf']>().mockResolvedValue('gone');
  const citationsFor = vi.fn<Awaited<ReturnType<AiCitationAccess['load']>>>().mockReturnValue([]);
  const load = vi.fn<AiCitationAccess['load']>().mockResolvedValue(citationsFor);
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
    { resolve, canStillRead, listReadable, stateOf } as unknown as AiScopeAccess,
    {} as RealtimePublisher,
    {} as AiCancelBus,
    { consume } as unknown as RateLimiter,
    settings,
    { add } as unknown as Queue<AiGenerateJob>,
    { peek } as unknown as ProviderGate,
    { load } as unknown as AiCitationAccess,
    budget,
    {} as AiGateWaiters,
    noModelRests,
  );
  return {
    service,
    resolve,
    consume,
    insertOrFind,
    listOpenIdsOf,
    findLastReadSeq,
    load,
    citationsFor,
    readable,
    canStillRead,
    listReadable,
    stateOf,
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
  const thread = { ...CHANNEL, projectId: 'p', rootMessageId: 'm' };

  it.each([
    ['a thread outside a project', { ...thread, projectId: null }],
    ['a channel', { ...thread, rootMessageId: null }],
    ['a project', { ...thread, channelId: null, rootMessageId: null, channelType: null }],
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

  it('takes a thread of a project channel', async () => {
    const { service, resolve, insertOrFind } = setup();
    resolve.mockResolvedValue(thread);
    await service.createRequest(tasksBody(), 'user-1');

    expect(insertOrFind).toHaveBeenCalledOnce();
    expect(insertOrFind.mock.calls[0]![0].params).toBeUndefined();
  });

  it('answers a stored result with its citations checked for the author', async () => {
    const { service, load, citationsFor, readable, rows } = setup();
    const input = body();
    await service.createRequest(input, 'user-1');
    const stored = { n: 1, sourceType: 'MESSAGE', sourceId: randomUUID() } as const;
    rows.get(input.clientRequestId)!.result = {
      text: 'Launch.',
      sufficient: true,
      citations: [{ ...stored, state: 'NO_ACCESS' }],
    };
    citationsFor.mockReturnValue([{ ...stored, state: 'DELETED' }]);

    const answer = await service.createRequest(input, 'user-1');

    expect(load).toHaveBeenCalledWith([{ ...stored, state: 'NO_ACCESS' }]);
    expect(citationsFor).toHaveBeenCalledWith(readable);
    expect(answer.result?.citations).toEqual([{ ...stored, state: 'DELETED' }]);
  });

  it('hides the whole result, cited or not, while the author cannot read the scope', async () => {
    const { service, citationsFor, canStillRead, rows } = setup();
    const input = body();
    const { id } = await service.createRequest(input, 'user-1');
    const result = { text: 'Launch.', sufficient: true, citations: [], taskDrafts: [] };
    rows.get(input.clientRequestId)!.result = result;
    canStillRead.mockResolvedValue(false);

    for (const answer of [
      await service.getRequest(id, 'user-1'),
      await service.createRequest(input, 'user-1'),
    ]) {
      expect(answer).toMatchObject({ status: 'DONE', result: null });
    }
    expect(citationsFor).not.toHaveBeenCalled();

    canStillRead.mockResolvedValue(true);
    expect((await service.getRequest(id, 'user-1')).result).toEqual(result);
  });
});

describe('AiRequestsService: a stored ai.source_gone (UL-935)', () => {
  it.each([
    ['gone', 'ai.source_gone'],
    ['denied', 'ai.generation_failed'],
  ] as const)('with the scope %s now is read as %s', async (state, code) => {
    const { service, stateOf, rows } = setup();
    const input = body();
    const { id } = await service.createRequest(input, 'user-1');
    Object.assign(rows.get(input.clientRequestId)!, {
      status: 'ERROR',
      errorCode: 'ai.source_gone',
    });
    stateOf.mockResolvedValue(state);

    // The read of it, and the same request sent again.
    for (const answer of [
      await service.getRequest(id, 'user-1'),
      await service.createRequest(input, 'user-1'),
    ]) {
      expect(answer.error).toEqual({ code, message: errorMessage(code) });
    }
    expect(stateOf).toHaveBeenLastCalledWith('user-1', rows.get(input.clientRequestId));
  });
});

describe('AiRequestsService: a catch-up (UL-405)', () => {
  it.each([
    ['a direct conversation', { channelType: 'DM' }],
    ['a group conversation', { channelType: 'GROUP' }],
    ['a thread', { rootMessageId: 'm' }],
    ['a project', { channelId: null, channelType: null, projectId: 'p' }],
  ] as const)('refuses %s before the limits, storing nothing', async (_name, change) => {
    const { service, resolve, consume, insertOrFind, findLastReadSeq, budget } = setup();
    const reserve = vi.spyOn(budget, 'reserve');
    resolve.mockResolvedValue({ ...CHANNEL, ...change });

    await expect(service.createRequest(body(), 'user-1')).rejects.toMatchObject({
      status: 400,
      response: { code: 'validation.failed', issues: [{ path: 'scope' }] },
    });
    for (const later of [findLastReadSeq, reserve, consume, insertOrFind]) {
      expect(later).not.toHaveBeenCalled();
    }
  });

  it('stores the position it was given and says it back, not the type of the channel', async () => {
    const { service, resolve, insertOrFind, findLastReadSeq } = setup();
    resolve.mockResolvedValue({ ...CHANNEL, channelType: 'PRIVATE' });
    // More than a number can hold.
    const afterSeq = '9007199254740993';

    const request = await service.createRequest({ ...body(), afterSeq }, 'user-1');

    expect(request.afterSeq).toBe(afterSeq);
    expect(findLastReadSeq).not.toHaveBeenCalled();
    const stored = insertOrFind.mock.calls[0]![0];
    expect(stored.params).toEqual({ afterSeq });
    expect(stored).not.toHaveProperty('channelType');
  });

  it.each([undefined, null])('takes the read pointer when the position is %s', async (afterSeq) => {
    const { service, insertOrFind, findLastReadSeq } = setup();
    findLastReadSeq.mockResolvedValue(42n);

    const request = await service.createRequest({ ...body(), afterSeq }, 'user-1');

    expect(findLastReadSeq).toHaveBeenCalledExactlyOnceWith('user-1', 'c');
    expect(insertOrFind.mock.calls[0]![0].params).toEqual({ afterSeq: '42' });
    expect(request.afterSeq).toBe('42');
  });

  it('answers a repeat with the stored position, whatever it asks now', async () => {
    const { service, findLastReadSeq } = setup();
    const input = body();
    await service.createRequest({ ...input, afterSeq: '5' }, 'user-1');

    expect((await service.createRequest(input, 'user-1')).afterSeq).toBe('5');
    expect(findLastReadSeq).not.toHaveBeenCalled();
  });

  it('counts nothing when the read pointer cannot be read', async () => {
    const { service, findLastReadSeq, consume, budget } = setup();
    const reserve = vi.spyOn(budget, 'reserve');
    const down = new Error('down');
    findLastReadSeq.mockRejectedValue(down);

    await expect(service.createRequest(body(), 'user-1')).rejects.toBe(down);
    expect(reserve).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });
});

describe('AiRequestsService and the sources of an answer (UL-397)', () => {
  const result = { text: 'Launch.', sufficient: true, citations: [] };
  const readScope = { channelIds: ['c1', 'c2'], projectIds: [] };

  async function stored(value: unknown, channelId: string | null = null) {
    const parts = setup();
    parts.resolve.mockResolvedValue({ ...CHANNEL, channelId });
    const input = body();
    const { id } = await parts.service.createRequest(input, 'user-1');
    parts.rows.get(input.clientRequestId)!.result = value as AiRequestRow['result'];
    const read = async () => {
      const answers = [
        await parts.service.getRequest(id, 'user-1'),
        await parts.service.createRequest(input, 'user-1'),
      ];
      expect(answers[1]).toEqual(answers[0]);
      return answers[0]!;
    };
    return { ...parts, read };
  }

  it('hides the answer while one source cannot be read, and shows it again after', async () => {
    const { read, readable, listReadable, citationsFor } = await stored({
      answer: result,
      readScope,
    });
    listReadable.mockResolvedValue({ ...readable, channelIds: new Set(['c1']) });
    expect(await read()).toMatchObject({ status: 'DONE', result: null });
    expect(listReadable).toHaveBeenCalledWith('user-1', 'w');
    expect(citationsFor).not.toHaveBeenCalled();

    listReadable.mockResolvedValue(readable);
    const shown = await read();
    expect(shown.result).toEqual(result);
    expect(JSON.stringify(shown)).not.toMatch(/readScope|"c1"/);
  });

  it('hides an answer that does not say what it was written from, unless one channel was asked', async () => {
    expect((await (await stored(result)).read()).result).toBeNull();
    expect((await (await stored(result, 'c')).read()).result).toEqual(result);
  });

  it('reads the sources first and every right after them', async () => {
    const { read, load, citationsFor, readable, canStillRead, listReadable } = await stored({
      answer: result,
      readScope,
    });
    const order: string[] = [];
    load.mockImplementation(async () => {
      await Promise.resolve();
      order.push('sources');
      return citationsFor;
    });
    canStillRead.mockImplementation(() => {
      order.push('scope');
      return Promise.resolve(true);
    });
    listReadable.mockImplementation(() => {
      order.push('lists');
      return Promise.resolve(readable);
    });

    await read();
    // Twice: a GET and a repeated POST.
    expect(order).toEqual(['sources', 'scope', 'lists', 'sources', 'scope', 'lists']);
  });

  it.each([
    [{ answer: result }],
    [{ answer: result, readScope: { channelIds: 'c1', projectIds: [] } }],
    [{ answer: { text: 'Launch.' }, readScope }],
  ])('hides an answer it cannot read: %j', async (value) => {
    expect((await (await stored(value, 'c')).read()).result).toBeNull();
  });

  it('is no answer at all to an api that does not know the sources yet', () => {
    // What `toAiRequest` did before: a rollback must not show what this version hides.
    expect(AiResult.safeParse(storedAnswer({ result, readScope })).success).toBe(false);
  });
});

describe('cancelAllOf (UL-565)', () => {
  it('goes on past a request that finished or failed to cancel, and never throws', async () => {
    const { service, listOpenIdsOf } = setup();
    listOpenIdsOf.mockResolvedValueOnce(['finished', 'broken', 'open']);
    const cancel = vi
      .spyOn(service, 'cancelRequest')
      .mockRejectedValueOnce(apiError(409, 'ai.request_already_finished'))
      .mockRejectedValueOnce(new Error('no redis'))
      .mockResolvedValueOnce({} as Awaited<ReturnType<AiRequestsService['cancelRequest']>>);

    await service.cancelAllOf('user');
    expect(cancel.mock.calls).toEqual([
      ['finished', 'user'],
      ['broken', 'user'],
      ['open', 'user'],
    ]);

    listOpenIdsOf.mockRejectedValueOnce(new Error('no database'));
    await expect(service.cancelAllOf('user')).resolves.toBeUndefined();
  });
});
