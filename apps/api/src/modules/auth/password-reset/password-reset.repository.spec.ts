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
    passwordResetToken: { findFirst: vi.fn() },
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
    user: {
      update: vi.fn().mockResolvedValue({ totpEnabledAt: null }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    signInLink: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    session: {
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    twoFactorBackupCode: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    userConsent: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    passkey: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    externalAccount: { findMany: vi.fn().mockResolvedValue([]) },
    twoFactorLoginChallenge: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    twoFactorRecovery: { update: vi.fn() },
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

describe('PasswordResetRepository.isUsable', () => {
  it('asks only for a live token of an active user', async () => {
    const { repository, prisma } = setup();
    prisma.passwordResetToken.findFirst.mockResolvedValue({ id: TOKEN_ID });
    await expect(repository.isUsable('f'.repeat(64))).resolves.toBe(true);
    expect(prisma.passwordResetToken.findFirst).toHaveBeenCalledWith({
      where: {
        tokenHash: 'f'.repeat(64),
        usedAt: null,
        supersededAt: null,
        expiresAt: { gt: expect.any(Date) as unknown },
        user: { deactivatedAt: null },
      },
      select: { id: true },
    });
    prisma.passwordResetToken.findFirst.mockResolvedValue(null);
    await expect(repository.isUsable('f'.repeat(64))).resolves.toBe(false);
  });
});

/** For resets with no recovery to cancel. */
const noRecovery = () => Promise.reject(new Error('No recovery was expected'));
const noCalls = () => Promise.resolve();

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

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
    expect(tx.passkey.count).not.toHaveBeenCalled();
    expect(tx.externalAccount.findMany).not.toHaveBeenCalled();
  });

  it('returns invalid for an already used token before locking', async () => {
    const { repository, tx } = consumeTransaction({ ...liveRow, usedAt: NOW });

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns invalid for a deactivated user', async () => {
    const { repository, tx } = consumeTransaction({
      ...liveRow,
      user: { ...liveRow.user, deactivatedAt: NOW },
    });

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns invalid when the user row cannot be locked as active', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw.mockResolvedValue([]);

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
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

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.session.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('resets the password, revokes sessions and drops challenges and sign-in links', async () => {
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

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toEqual({
      outcome: 'reset',
      userId: USER_ID,
      email: 'ada@example.com',
      locale: 'en',
      tokenId: TOKEN_ID,
      revokedSessionIds: ['session-1', 'session-2'],
      cancelledRecoveryIds: [],
      twoFactorEnabled: false,
      remaining: { passkeys: 0, linked: [] },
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
    expect(tx.signInLink.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, usedAt: null, supersededAt: null },
      data: { supersededAt: expect.any(Date) as unknown },
    });
    // A verified account keeps its own factors.
    expect(tx.twoFactorBackupCode.deleteMany).not.toHaveBeenCalled();
    expect(tx.passkey.deleteMany).not.toHaveBeenCalled();
    expect(tx.userConsent.deleteMany).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: USER_ID },
      data: { passwordHash: '$argon2id$hash' },
      select: { totpEnabledAt: true },
    });
  });

  it('cancels every live two-factor recovery under the user lock, with its audit row (UL-811)', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: USER_ID }]) // user lock
      .mockResolvedValueOnce([{ id: TOKEN_ID }]) // conditional UPDATE won
      .mockResolvedValueOnce([
        { id: 'recovery-1', status: 'PENDING' },
        { id: 'recovery-2', status: 'DRAFT' },
      ]);
    tx.user.update.mockResolvedValue({ totpEnabledAt: NOW });
    const record = vi.fn().mockResolvedValue(undefined);

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', record, noCalls),
    ).resolves.toMatchObject({
      outcome: 'reset',
      cancelledRecoveryIds: ['recovery-1', 'recovery-2'],
      twoFactorEnabled: true,
    });

    expect(tx.$queryRaw).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining([expect.stringContaining('FROM users')]),
      USER_ID,
    );
    expect(tx.$queryRaw).toHaveBeenNthCalledWith(
      3,
      expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
      USER_ID,
    );
    for (const [id, status] of [
      ['recovery-1', 'PENDING'],
      ['recovery-2', 'DRAFT'],
    ]) {
      expect(tx.twoFactorRecovery.update).toHaveBeenCalledWith({
        where: { id },
        // The sealed cancel token goes too, or the sweep could still send and activate a draft.
        data: {
          status: 'CANCELLED',
          finishedAt: expect.any(Date) as unknown,
          draftTokenEncrypted: null,
        },
      });
      expect(record).toHaveBeenCalledWith(tx, { id, userId: USER_ID, status });
    }
  });

  it('reads what still opens the account inside the reset transaction', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: USER_ID }]) // user lock
      .mockResolvedValueOnce([{ id: TOKEN_ID }]); // conditional UPDATE won
    tx.passkey.count.mockResolvedValue(2);
    tx.externalAccount.findMany.mockResolvedValue([{ provider: 'github', providerLogin: 'ada' }]);

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, noCalls),
    ).resolves.toMatchObject({
      remaining: { passkeys: 2, linked: [{ provider: 'github', login: 'ada' }] },
    });
    expect(tx.passkey.count).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(tx.externalAccount.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { provider: true, providerLogin: true },
      orderBy: { provider: 'asc' },
    });
  });

  it('sweeps planted access of a never-verified account before writing the new password', async () => {
    const { repository, tx } = consumeTransaction(liveRow);
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: USER_ID }]) // user lock
      .mockResolvedValueOnce([{ id: TOKEN_ID }]); // conditional UPDATE won
    tx.session.updateManyAndReturn.mockResolvedValue([{ id: 'session-1' }]);
    tx.user.updateMany.mockResolvedValue({ count: 1 }); // the address was unverified
    const endCalls = vi.fn().mockResolvedValue(undefined);

    await expect(
      repository.consume('f'.repeat(64), '$argon2id$hash', noRecovery, endCalls),
    ).resolves.toMatchObject({
      outcome: 'reset',
      // Still named, so their sockets are disconnected.
      revokedSessionIds: ['session-1'],
    });
    expect(tx.twoFactorBackupCode.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(tx.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(tx.userConsent.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0]!;
    expect(order(tx.session.updateManyAndReturn)).toBeLessThan(order(tx.user.updateMany));
    expect(order(tx.user.updateMany)).toBeLessThan(order(tx.user.update));
    // What remains is read after the sweep, so a removed passkey is not reported.
    expect(order(tx.passkey.deleteMany)).toBeLessThan(order(tx.passkey.count));
    // The calls of the revoked sessions, after every other statement: their locks go last (UL-1098).
    expect(endCalls).toHaveBeenCalledExactlyOnceWith(tx, USER_ID);
    expect(order(tx.externalAccount.findMany)).toBeLessThan(order(endCalls));
  });
});
