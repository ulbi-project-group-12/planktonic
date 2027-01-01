import { describe, expect, it, vi } from 'vitest';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { DecisionsRepository } from './decisions.repository.js';

function failingInsert(error: Error) {
  const update = vi.fn();
  const tx = {
    // The two membership reads, then the decision itself: still ACCEPTED, as without its lock.
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{ role: 'MEMBER' }])
      .mockResolvedValueOnce([{ role: 'MEMBER' }])
      .mockResolvedValueOnce([{ status: 'ACCEPTED' }]),
    decision: { create: vi.fn(() => Promise.reject(error)), update },
  };
  const $transaction = (operation: (client: unknown) => Promise<unknown>) => operation(tx);
  const repository = new DecisionsRepository(
    { $transaction } as unknown as PrismaService,
    { add: vi.fn() } as unknown as OutboxService,
  );
  const replace = () =>
    repository.supersedeDecision(
      'workspace',
      'project',
      'decision',
      { title: 'New', body: 'why', reason: 'changed' },
      'user',
      () => true,
    );
  return { replace, update };
}

const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test', meta });

/** The shape the pg driver adapter gives a unique violation. */
const uniqueViolation = (index: string) =>
  prismaError('P2002', {
    driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index } } },
  });

describe('DecisionsRepository.supersedeDecision', () => {
  it('turns a violation of the unique supersedes_id into "already superseded"', async () => {
    const { replace, update } = failingInsert(uniqueViolation('decisions_supersedes_id_key'));

    await expect(replace()).resolves.toBe('already_superseded');
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['another unique index', uniqueViolation('decisions_pkey')],
    ['a unique index without a name', prismaError('P2002')],
    ['another constraint', prismaError('P2003')],
  ])('rethrows a violation of %s', async (_name, error) => {
    await expect(failingInsert(error).replace()).rejects.toBe(error);
  });
});

describe('DecisionsRepository and the AI search index (UL-392)', () => {
  function setup() {
    const add = vi.fn<(...args: unknown[]) => void>();
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ role: 'MEMBER' }])
        .mockResolvedValueOnce([{ role: 'MEMBER' }])
        // The source message, or the decision that is replaced.
        .mockResolvedValueOnce([{ id: 'x', status: 'ACCEPTED' }]),
      decision: { create: vi.fn().mockResolvedValue({ id: 'new' }), update: vi.fn() },
    };
    const $transaction = (operation: (client: unknown) => Promise<unknown>) => operation(tx);
    const repository = new DecisionsRepository(
      { $transaction } as unknown as PrismaService,
      { add } as unknown as OutboxService,
    );
    const written = () => add.mock.calls.map(([client, ...event]) => [client === tx, ...event]);
    return { repository, written };
  }

  it('writes the event of a new decision in its transaction', async () => {
    const { repository, written } = setup();

    await repository.createDecision(
      'workspace',
      'project',
      { title: 'New', body: 'why', sourceMessageId: 'message' },
      'user',
      () => true,
    );

    expect(written()).toEqual([[true, 'ai.index.decision', { decisionId: 'new' }]]);
  });

  it('writes it for both sides of a replacement', async () => {
    const { repository, written } = setup();

    await repository.supersedeDecision(
      'workspace',
      'project',
      'OLD',
      { title: 'New', body: 'why', reason: 'changed' },
      'user',
      () => true,
    );

    expect(written()).toEqual([
      [true, 'ai.index.decision', { decisionId: 'new' }],
      [true, 'ai.index.decision', { decisionId: 'old' }],
    ]);
  });
});

describe('DecisionsRepository.createDecision', () => {
  function setup(sources: { id: string }[]) {
    const $queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ role: 'MEMBER' }])
      .mockResolvedValueOnce([{ role: 'MEMBER' }])
      .mockResolvedValueOnce(sources);
    const create = vi.fn().mockResolvedValue({ id: 'new' });
    const $transaction = (operation: (client: unknown) => Promise<unknown>) =>
      operation({ $queryRaw, decision: { create } });
    const repository = new DecisionsRepository(
      { $transaction } as unknown as PrismaService,
      { add: vi.fn() } as unknown as OutboxService,
    );
    const save = (input: { sourceMessageId?: string; sourceThreadRootId?: string }) =>
      repository.createDecision(
        'workspace',
        'project',
        { title: 'New', body: 'why', ...input },
        'user',
        () => true,
      );
    return { save, create, lockedId: () => $queryRaw.mock.calls[2]?.[1] as unknown };
  }

  it.each([{ sourceMessageId: 'message' }, { sourceThreadRootId: 'root' }])(
    'locks and stores the source %o',
    async (input) => {
      const { save, create, lockedId } = setup([{ id: 'x' }]);
      await expect(save(input)).resolves.toEqual({ id: 'new' });
      expect(lockedId()).toBe(Object.values(input)[0]);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining(input) as unknown }),
      );
    },
  );

  it('stores nothing when the root was deleted since the check', async () => {
    const { save, create } = setup([]);
    await expect(save({ sourceThreadRootId: 'root' })).resolves.toBe('source_gone');
    expect(create).not.toHaveBeenCalled();
  });
});
