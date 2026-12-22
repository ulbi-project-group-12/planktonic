import { describe, expect, it, vi } from 'vitest';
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
  const repository = new DecisionsRepository({ $transaction } as unknown as PrismaService);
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
