// UL-951: the rules of an admin's changes to the models of the shared AI provider. The locks, the
// Redis scripts, the queue and the routes: test/integration/admin-ai-models.int-spec.ts.
import { HttpException, Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiModel } from '../../generated/prisma/client.js';
import type { BreakerReading, BreakerSetOutcome } from '../ai/ai-model-breaker.js';
import type { AiModelChange } from './admin-ai-models.repository.js';
import { AdminAiModelsService } from './admin-ai-models.service.js';
import type { LockedCaller } from './admin-user-actions.repository.js';

const TX = { name: 'transaction' };
const reason = 'answers are slow';
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: '01936b2e-0000-7000-8000-000000000002',
  request: { requestId: 'req-1', ip: null, userAgent: null },
  route: { method: 'PATCH', originalUrl: '/api/admin/ai/models/1' },
};
const inMode: LockedCaller = {
  platformRole: 'PLATFORM_ADMIN',
  totpEnabledAt: new Date(),
  adminModeUntil: new Date(Date.now() + 60 * 60 * 1000),
};
const closed: BreakerReading = { state: 'closed', cause: null, leftMs: null };
const manual: BreakerReading = { state: 'open', cause: 'manual', leftMs: 60_000 };

const idOf = (n: number) => `01936b2e-0000-7000-8000-0000000000a${String(n)}`;
const [A, B, C, D] = [1, 2, 3, 4].map(idOf) as [string, string, string, string];
const NAMES: Record<string, string> = { [A]: 'a', [B]: 'b', [C]: 'c', [D]: 'd' };

/** Switched on, free and structured unless told otherwise. */
const model = (id: string, change: Partial<AiModel> = {}): AiModel => ({
  ...{ id, provider: 'openrouter', modelId: NAMES[id]!, displayName: id, contextLength: 1000 },
  ...{ maxCompletionTokens: null, isFree: true, supportedParameters: [] },
  ...{ supportsStructuredOutputs: true, expirationDate: null, missingFromCatalogSince: null },
  ...{ enabled: true, priority: 0, disabledReason: null, updatedById: null },
  ...{ catalogSyncedAt: new Date(0), createdAt: new Date(0), updatedAt: new Date(0) },
  ...change,
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockReset().mockReturnValue(undefined);
  }
});

interface Around {
  admin?: LockedCaller | null;
  breaker?: BreakerReading;
  /** What Redis says to the change of a breaker. */
  set?: BreakerSetOutcome;
}

function setup(rows: AiModel[], { admin = inMode, breaker = closed, set = 'done' }: Around = {}) {
  const record = vi.fn().mockResolvedValue({ id: 'audit-1' });
  const update = vi.fn((_tx: unknown, id: string, change: AiModelChange) => {
    for (const row of rows) if (row.id === id) Object.assign(row, change);
    return Promise.resolve();
  });
  const setBreaker = vi.fn().mockResolvedValue(set);
  const add = vi.fn((_name: string, _data: unknown, { jobId }: { jobId: string }) =>
    Promise.resolve({ id: jobId }),
  );
  const service = new AdminAiModelsService(
    {
      list: () => Promise.resolve([...rows]),
      find: (id: string) => Promise.resolve(rows.find((row) => row.id === id) ?? null),
      lockAll: () => Promise.resolve([...rows]),
      update,
    } as never,
    {
      transaction: (work: (tx: unknown) => Promise<unknown>) => work(TX),
      lockCaller: () => Promise.resolve(admin),
    } as never,
    {
      read: (asked: unknown[]) => Promise.resolve(asked.map(() => breaker)),
      set: setBreaker,
    } as never,
    { record } as never,
    { add } as never,
  );
  const actions = () => record.mock.calls.map(([, entry]) => (entry as { action: string }).action);
  return { service, record, update, setBreaker, add, actions, rows };
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof HttpException)) throw new Error('Expected a refusal', { cause: error });
  return error.getResponse() as { statusCode: number; code: string; models?: { id: string }[] };
}

const on = { enabled: true, disabledReason: null };
const off = { enabled: false, disabledReason: null };

describe('AdminAiModelsService.list', () => {
  it('has the chain first, in its order, and says what holds a model back', async () => {
    const { service } = setup([
      model(D, { enabled: false, isFree: false, disabledReason: 'paid' }),
      model(C, { priority: 1 }),
      model(B, { priority: 0, supportsStructuredOutputs: false }),
      model(A, { priority: 1 }),
    ]);

    const { models } = await service.list();

    expect(models.map((m) => [m.id, m.place, m.blockedBy, m.disabledReason])).toEqual([
      [B, null, 'no_structured_outputs', null],
      [A, 1, null, null],
      [C, 2, null, null],
      [D, null, 'paid', 'paid'],
    ]);
  });
});

describe('AdminAiModelsService.update', () => {
  it('puts a model that comes on at the end, and journals it', async () => {
    const t = setup([
      model(A, { priority: 1 }),
      model(B, { priority: 4 }),
      model(C, { enabled: false, disabledReason: 'missing', priority: 0 }),
      model(D, { enabled: false, priority: 9 }),
    ]);
    const expected = { enabled: false, disabledReason: 'missing' as const };

    const { models } = await t.service.update(C, { enabled: true, expected, reason }, caller);

    expect(models.slice(0, 3).map(({ id, place }) => [id, place])).toEqual([
      [A, 1],
      [B, 2],
      [C, 3],
    ]);
    expect(t.rows[2]).toMatchObject({ ...on, priority: 5, updatedById: caller.userId });
    expect(t.record.mock.calls).toEqual([
      [
        TX,
        {
          actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
          action: 'ai_model.enable',
          target: { type: 'ai_model', id: C },
          before: expected,
          after: on,
          meta: { provider: 'openrouter', modelId: 'c' },
          reason,
          request: caller.request,
        },
      ],
    ]);
  });

  it('switches off and leaves the place as it was', async () => {
    const t = setup([model(A, { priority: 3 })]);
    await t.service.update(A, { enabled: false, expected: on, reason }, caller);
    expect(t.rows[0]).toMatchObject({ ...off, priority: 3 });
    expect(t.actions()).toEqual(['ai_model.disable']);
  });

  it('leaves alone what is already so, whatever was expected', async () => {
    const t = setup([model(A)]);
    await t.service.update(A, { enabled: true, expected: off, reason }, caller);
    expect(t.update).not.toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();
  });

  it.each([
    ['the sync switched it off', { ...off, disabledReason: 'expiring' }, true, off],
    ['another admin switched it on', on, false, off],
  ])('answers 409 with the list when %s since', async (_name, now, enabled, expected) => {
    const t = setup([model(A, now)]);
    const body = await refusal(t.service.update(A, { enabled, expected, reason }, caller));
    expect(body).toMatchObject({ statusCode: 409, code: 'request.conflict', models: [now] });
    expect(t.update).not.toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();
  });

  it.each([{ isFree: false }, { supportsStructuredOutputs: false }])(
    'never switches on a model with %o',
    async (what) => {
      const t = setup([model(A, { enabled: false, ...what })]);
      const body = await refusal(
        t.service.update(A, { enabled: true, expected: off, reason }, caller),
      );
      expect(body).toMatchObject({ statusCode: 409, code: 'admin.ai_model_unusable' });
      expect(t.update).not.toHaveBeenCalled();
      expect(t.record).not.toHaveBeenCalled();
    },
  );

  it('answers 404 for an unknown model', async () => {
    const t = setup([model(A)]);
    const body = { enabled: true, expected: off, reason };
    expect(await refusal(t.service.update(B, body, caller))).toMatchObject({ statusCode: 404 });
  });
});

describe('AdminAiModelsService.reorder', () => {
  const chain = () => [model(A), model(B), model(C, { enabled: false }), model(D, { priority: 7 })];

  it('numbers the models that are on, and journals both orders', async () => {
    const t = setup(chain());
    const body = { ids: [D, A, B], expectedIds: [A, B, D], reason };

    const { models } = await t.service.reorder(body, caller);

    expect(models.map(({ id }) => id)).toEqual([D, A, B, C]);
    expect(t.rows.map(({ priority }) => priority)).toEqual([2, 3, 0, 1]);
    expect(t.record).toHaveBeenCalledExactlyOnceWith(
      TX,
      expect.objectContaining({
        ...{ action: 'ai_model.reorder', reason },
        target: { type: 'ai_model_chain', id: 'openrouter' },
        before: { order: ['a', 'b', 'd'] },
        after: { order: ['d', 'a', 'b'] },
      }),
    );
  });

  it('answers 409 with the list when the order or a switch is another by now', async () => {
    for (const expectedIds of [
      [B, A, D],
      [A, B, C, D],
      [A, B],
    ]) {
      const t = setup(chain());
      const ids = [...expectedIds].reverse();
      const body = await refusal(t.service.reorder({ ids, expectedIds, reason }, caller));
      expect(body).toMatchObject({ statusCode: 409, code: 'request.conflict' });
      expect(body.models?.map(({ id }) => id)).toEqual([A, B, D, C]);
      expect(t.update).not.toHaveBeenCalled();
      expect(t.record).not.toHaveBeenCalled();
    }
  });

  it('changes nothing when the order is already so, and answers 400 for an unknown model', async () => {
    const t = setup(chain());
    await t.service.reorder({ ids: [A, B, D], expectedIds: [D, B, A], reason }, caller);
    const unknown = { ids: [idOf(9), A], expectedIds: [A, idOf(9)], reason };
    expect(await refusal(t.service.reorder(unknown, caller))).toMatchObject({
      ...{ statusCode: 400, code: 'validation.failed', issues: [{ path: 'ids' }] },
    });
    expect(t.update).not.toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();
  });
});

describe('AdminAiModelsService.setBreaker', () => {
  const open = { state: 'open' as const, expectedManual: false, reason };

  it('journals the change, then makes it', async () => {
    const t = setup([model(A)]);
    await t.service.setBreaker(A, open, caller);
    expect(t.record).toHaveBeenCalledExactlyOnceWith(
      TX,
      expect.objectContaining({
        action: 'ai_model.breaker',
        target: { type: 'ai_model', id: A },
        before: closed,
        after: { state: 'open', cause: 'manual', leftMs: 15 * 60_000 },
        reason,
      }),
    );
    expect(t.setBreaker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: 'openrouter', modelId: 'a' }),
      'open',
      false,
    );
    expect(t.record.mock.invocationCallOrder[0]).toBeLessThan(
      t.setBreaker.mock.invocationCallOrder[0]!,
    );
  });

  it('answers 409 when another admin opened or closed it since', async () => {
    const opened = setup([model(A)], { breaker: manual });
    const shut = { ...open, state: 'closed' as const };
    expect(await refusal(opened.service.setBreaker(A, shut, caller))).toMatchObject({
      ...{ statusCode: 409, code: 'request.conflict', models: [{ breaker: manual }] },
    });
    const ended = setup([model(A)]);
    const again = { ...open, expectedManual: true };
    expect(await refusal(ended.service.setBreaker(A, again, caller))).toMatchObject({
      statusCode: 409,
    });
    for (const t of [opened, ended]) {
      expect(t.record).not.toHaveBeenCalled();
      expect(t.setBreaker).not.toHaveBeenCalled();
    }
  });

  it('answers 503 without Redis, before anything is journaled', async () => {
    const t = setup([model(A)], { breaker: { state: 'unknown', cause: null, leftMs: null } });
    expect(await refusal(t.service.setBreaker(A, open, caller))).toMatchObject({ statusCode: 503 });
    expect(t.record).not.toHaveBeenCalled();
    expect(t.setBreaker).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', 503],
    ['changed', 409],
  ] as const)('journals that it failed when Redis says %s', async (set, statusCode) => {
    const t = setup([model(A)], { set });
    expect(await refusal(t.service.setBreaker(A, open, caller))).toMatchObject({ statusCode });
    expect(t.actions()).toEqual(['ai_model.breaker', 'ai_model.breaker_failed']);
    expect(t.record).toHaveBeenLastCalledWith(
      TX,
      expect.objectContaining({
        meta: {
          ...{ provider: 'openrouter', modelId: 'a' },
          ...{ requestAuditId: 'audit-1', outcome: set },
        },
      }),
    );
  });
});

describe('AdminAiModelsService.refreshCatalog', () => {
  it('adds one job for all who ask while it waits or runs', async () => {
    const t = setup([]);
    await expect(t.service.refreshCatalog({ reason }, caller)).resolves.toEqual({ queued: true });
    expect(t.add).toHaveBeenCalledExactlyOnceWith(
      'sync',
      {},
      { jobId: 'audit-1', deduplication: { id: 'refresh' } },
    );
    t.add.mockResolvedValue({ id: 'the one before' });
    await expect(t.service.refreshCatalog({ reason }, caller)).resolves.toEqual({ queued: false });
    expect(t.actions()).toEqual(['ai_catalog.refresh', 'ai_catalog.refresh']);
  });

  it('answers 503 when the queue does not take it, and journals that', async () => {
    const t = setup([]);
    t.add.mockRejectedValue(new Error('Connection is closed.'));
    expect(await refusal(t.service.refreshCatalog({ reason }, caller))).toMatchObject({
      statusCode: 503,
    });
    expect(t.actions()).toEqual(['ai_catalog.refresh', 'ai_catalog.refresh_failed']);
  });
});

describe('every change', () => {
  const changes: [string, (t: ReturnType<typeof setup>) => Promise<unknown>][] = [
    ['switch', (t) => t.service.update(A, { enabled: false, expected: on, reason }, caller)],
    ['order', (t) => t.service.reorder({ ids: [B, A], expectedIds: [A, B], reason }, caller)],
    [
      'breaker',
      (t) => t.service.setBreaker(A, { state: 'open', expectedManual: false, reason }, caller),
    ],
    ['refresh', (t) => t.service.refreshCatalog({ reason }, caller)],
  ];

  it.each(changes)('asks for the rights again under the lock: %s', async (_name, run) => {
    for (const [admin, statusCode] of [
      [null, 401],
      [{ ...inMode, platformRole: null }, 404],
      [{ ...inMode, adminModeUntil: new Date(0) }, 403],
    ] as const) {
      const t = setup([model(A), model(B)], { admin });
      expect(await refusal(run(t))).toMatchObject({ statusCode });
      for (const touched of [t.update, t.record, t.setBreaker, t.add]) {
        expect(touched).not.toHaveBeenCalled();
      }
    }
  });

  it.each(changes)('fails with its journal record: %s', async (_name, run) => {
    const t = setup([model(A), model(B)]);
    t.record.mockRejectedValue(new Error('database is away'));
    await expect(run(t)).rejects.toThrow('database is away');
    // Redis and the queue are asked only after the record; the rows roll back with it.
    expect(t.setBreaker).not.toHaveBeenCalled();
    expect(t.add).not.toHaveBeenCalled();
  });
});
