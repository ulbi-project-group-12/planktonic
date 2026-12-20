import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import {
  type NewPasswordResetToken,
  PasswordResetRepository,
} from './password-reset.repository.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000004';
const TOKEN_ID = '019a8f00-0000-7000-8000-000000000005';
const NOW = new Date('2026-12-19T12:00:00.000Z');

const tokenRow: NewPasswordResetToken = {
  id: TOKEN_ID,
  userId: USER_ID,
  tokenHash: 'f'.repeat(64),
  requestIp: '127.0.0.1',
  requestUserAgent: 'vitest',
  expiresAt: new Date('2026-12-19T12:30:00.000Z'),
};

function setup() {
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    passwordResetToken: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  const repository = new PasswordResetRepository(prisma as unknown as PrismaService);
  return { repository, prisma, $queryRaw: prisma.$queryRaw };
}

function setupTransaction() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    passwordResetToken: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({}),
    },
    user: { update: vi.fn() },
    session: { updateManyAndReturn: vi.fn().mockResolvedValue([]) },
    twoFactorLoginChallenge: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
  const prisma = {
    $transaction: vi.fn((callback: (tx: unknown) => unknown) => Promise.resolve(callback(tx))),
  };
  const repository = new PasswordResetRepository(prisma as unknown as PrismaService);
  return { repository, tx, prisma };
}

describe('PasswordResetRepository.findActiveUserByEmail', () => {
  it('finds only active users case-insensitively with a bound email parameter', async () => {
    const { repository, $queryRaw } = setup();
    $queryRaw.mockResolvedValue([{ id: USER_ID, email: 'Ada@example.com', locale: 'ru' }]);

    await expect(repository.findActiveUserByEmail('ADA@example.com')).resolves.toEqual({
      id: USER_ID,
      email: 'Ada@example.com',
      locale: 'ru',
    });
    expect($queryRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('lower(email) = lower(')]),
      'ADA@example.com',
    );
  });

  it('returns null when no active user has the address', async () => {
    const { repository, $queryRaw } = setup();
    $queryRaw.mockResolvedValue([]);
    await expect(repository.findActiveUserByEmail('none@example.com')).resolves.toBeNull();
  });
});

describe('PasswordResetRepository.replaceLiveToken', () => {
  it('locks the user, supersedes live tokens, drops long-expired ones and creates the row', async () => {
    const { repository, tx } = setupTransaction();
    tx.$queryRaw.mockResolvedValue([{ id: USER_ID }]);

    await expect(repository.replaceLiveToken(tokenRow, NOW)).resolves.toBe(true);

    expect(tx.$queryRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
      expect.anything(),
    );
    expect(tx.passwordResetToken.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, usedAt: null, supersededAt: null },
      data: { supersededAt: NOW },
    });
    expect(tx.passwordResetToken.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        expiresAt: { lt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000) },
      },
    });
    expect(tx.passwordResetToken.create).toHaveBeenCalledWith({
      data: { ...tokenRow, createdAt: NOW },
    });
  });

  it('does not store a token when the user row is deactivated or missing', async () => {
    const { repository, tx } = setupTransaction();
    tx.$queryRaw.mockResolvedValue([]);

    await expect(repository.replaceLiveToken(tokenRow, NOW)).resolves.toBe(false);
    expect(tx.passwordResetToken.create).not.toHaveBeenCalled();
    expect(tx.passwordResetToken.updateMany).not.toHaveBeenCalled();
  });
});

describe('PasswordResetRepository.hasToken', () => {
  it('reports whether a token hash exists', async () => {
    const { repository, prisma } = setup();
    prisma.passwordResetToken.findUnique.mockResolvedValue({ id: TOKEN_ID });
    await expect(repository.hasToken('f'.repeat(64))).resolves.toBe(true);
    prisma.passwordResetToken.findUnique.mockResolvedValue(null);
    await expect(repository.hasToken('f'.repeat(64))).resolves.toBe(false);
  });
});

describe('PasswordResetRepository.consume', () => {
  const liveRow = {
    id: TOKEN_ID,
    userId: USER_ID,
    usedAt: null,
    user: { email: 'ada@example.com', locale: 'en', deactivatedAt: null },
  };

  function consumeTransaction(token: object | null) {
    const { repository, tx } = setupTransaction();
    tx.passwordResetToken.findUnique.mockResolvedValue(token);
    return { repository, tx };
  }

  it('returns invalid for an unknown token hash before any write', async () => {
    const { repository, tx } = consumeTransaction(null);

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('returns invalid for an already used token before locking', async () => {
    const { repository, tx } = consumeTransaction({ ...liveRow, usedAt: NOW });

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns invalid for a deactivated user', async () => {
    const { repository, tx } = consumeTransaction({
      ...liveRow,
      user: { ...liveRow.user, deactivatedAt: NOW },
    });

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns invalid when the user row cannot be locked as active', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw.mockResolvedValue([]);

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('returns invalid when the conditional update loses the race or the token died', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: USER_ID }]) // user lock
      .mockResolvedValueOnce([]); // conditional UPDATE: expired, superseded or spent
    tx.passwordResetToken.findUnique
      .mockReset()
      .mockResolvedValueOnce(liveRow) // first read
      .mockResolvedValueOnce(liveRow); // re-read after the lock

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('resets the password, verifies the address once, revokes sessions and drops challenges', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    const revoked = [{ id: 'session-1' }, { id: 'session-2' }];
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: USER_ID }]) // user lock
      .mockResolvedValueOnce([{ id: TOKEN_ID }]); // conditional UPDATE won
    tx.passwordResetToken.findUnique
      .mockReset()
      .mockResolvedValueOnce(liveRow) // first read
      .mockResolvedValueOnce(liveRow); // re-read after the lock
    tx.session.updateManyAndReturn.mockResolvedValue(revoked);

    await expect(repository.consume('f'.repeat(64), '$argon2id$hash')).resolves.toEqual({
      outcome: 'reset',
      userId: USER_ID,
      email: 'ada@example.com',
      locale: 'en',
      tokenId: TOKEN_ID,
      revokedSessionIds: ['session-1', 'session-2'],
    });

    expect(tx.session.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: USER_ID, revokedAt: null }) as unknown,
        select: { id: true },
      }),
    );
    expect(tx.twoFactorLoginChallenge.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, consumedAt: null },
    });
    // The password write is one parameterized raw update that never clears a verified address.
    const rawCalls = tx.$queryRaw.mock.calls as unknown as [string[], ...unknown[]][];
    const passwordWrite = rawCalls.find((call) => call[0].join(' ').includes('password_hash'));
    expect(passwordWrite).toBeDefined();
    expect(passwordWrite![0].join(' ')).toContain('COALESCE');
    expect(passwordWrite).toContain('$argon2id$hash');
    expect(passwordWrite).toContain(USER_ID);
  });
});
