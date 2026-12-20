import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { SessionRepository } from './session.repository.js';

const row = {
  id: '019a8f00-0000-7000-8000-000000000005',
  userId: '019a8f00-0000-7000-8000-000000000004',
  browser: null,
  os: null,
  refreshTokenHash: 'hash',
  expiresAt: new Date('2026-12-08T00:00:00.000Z'),
  client: 'WEB' as const,
};

function setup() {
  const prisma = {
    $transaction: vi.fn((operations: unknown[]) => Promise.all(operations)),
    user: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    session: { create: vi.fn().mockResolvedValue(row) },
  };
  return { prisma, repository: new SessionRepository(prisma as unknown as PrismaService) };
}

describe('SessionRepository.create', () => {
  it('inserts the session alone without a language to fill', async () => {
    const { prisma, repository } = setup();
    await expect(repository.create(row)).resolves.toEqual(row);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('saves a missing language in the same transaction as the session (UL-451)', async () => {
    const { prisma, repository } = setup();
    await expect(repository.create(row, 'ru')).resolves.toEqual(row);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.user.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: row.userId, locale: null },
      data: { locale: 'ru' },
    });
    expect(prisma.session.create).toHaveBeenCalledExactlyOnceWith({ data: row });
  });
});

describe('SessionRepository.createIfTwoFactorUnchanged', () => {
  const CHALLENGE_ID = '019a8f00-0000-7000-8000-000000000006';

  function setupTransaction(challenges: number) {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ totp_enabled_at: new Date(), totp_generation: 3 }]),
      twoFactorLoginChallenge: { deleteMany: vi.fn().mockResolvedValue({ count: challenges }) },
      session: { create: vi.fn().mockResolvedValue(row) },
    };
    const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) };
    return { tx, repository: new SessionRepository(prisma as unknown as PrismaService) };
  }

  it('spends the login challenge together with the session', async () => {
    const { tx, repository } = setupTransaction(1);
    await expect(
      repository.createIfTwoFactorUnchanged(row, CHALLENGE_ID, undefined, 3),
    ).resolves.toBe(true);
    expect(tx.twoFactorLoginChallenge.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: CHALLENGE_ID,
        userId: row.userId,
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) as unknown },
      },
    });
    expect(tx.session.create).toHaveBeenCalledExactlyOnceWith({ data: row });
  });

  it('writes no session when a password reset deleted the challenge (UL-811)', async () => {
    const { tx, repository } = setupTransaction(0);
    await expect(
      repository.createIfTwoFactorUnchanged(row, CHALLENGE_ID, undefined, 3),
    ).resolves.toBe(false);
    expect(tx.session.create).not.toHaveBeenCalled();
  });

  it('leaves the challenge alone when the two-factor setting changed', async () => {
    const { tx, repository } = setupTransaction(1);
    await expect(
      repository.createIfTwoFactorUnchanged(row, CHALLENGE_ID, undefined, 2),
    ).resolves.toBe(false);
    expect(tx.twoFactorLoginChallenge.deleteMany).not.toHaveBeenCalled();
    expect(tx.session.create).not.toHaveBeenCalled();
  });
});
