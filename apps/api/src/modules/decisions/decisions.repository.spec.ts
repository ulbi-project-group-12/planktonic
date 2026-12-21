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

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test' });

describe('DecisionsRepository.supersedeDecision', () => {
  it('turns a violation of the unique supersedes_id into "already superseded"', async () => {
    const { replace, update } = failingInsert(prismaError('P2002'));

    await expect(replace()).resolves.toBe('already_superseded');
    expect(update).not.toHaveBeenCalled();
  });

  it('rethrows any other database error', async () => {
    const error = prismaError('P2003');

    await expect(failingInsert(error).replace()).rejects.toBe(error);
  });
});
