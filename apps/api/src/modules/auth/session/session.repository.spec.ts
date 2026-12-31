import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { PasswordResetRepository } from '../password-reset/password-reset.repository.js';
import { TwoFactorRecoveryRepository } from '../two-factor/two-factor-recovery.repository.js';
import { TwoFactorRepository } from '../two-factor/two-factor.repository.js';
import { REVOKE_TIMEOUT_MS, SessionRepository } from './session.repository.js';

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

describe('SessionRepository rotation (UL-874)', () => {
  const now = new Date('2026-12-07T23:00:00.000Z');
  const graceStart = new Date('2026-12-07T22:59:30.000Z');
  const expiresAt = new Date('2026-12-14T23:00:00.000Z');

  // What the SQL matches is proved on Postgres: auth-session and mobile-refresh int-specs.
  function setupRotation(count: number) {
    const calls: { sql: string; values: unknown[] }[] = [];
    const prisma = {
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?'), values });
        return Promise.resolve([]);
      },
      $executeRaw: (query: Prisma.Sql) => {
        calls.push({ sql: query.sql, values: query.values });
        return Promise.resolve(count);
      },
      $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
    };
    return { calls, repository: new SessionRepository(prisma as unknown as PrismaService) };
  }

  const rotations = [
    [
      'the rotation',
      (repository: SessionRepository) =>
        repository.rotateRefreshToken(row.id, 'old', 'new', now, expiresAt),
    ],
    [
      'the retry window',
      (repository: SessionRepository) =>
        repository.rotateWithinGrace(row.id, 'old', 'new', now, graceStart, expiresAt),
    ],
  ] as const;

  it.each(rotations)(
    '%s locks the row, then moves the end of a live session',
    async (_, rotate) => {
      const { calls, repository } = setupRotation(1);
      await expect(rotate(repository)).resolves.toBe(true);
      expect(calls).toHaveLength(2);
      const [lock, update] = calls;
      expect(lock!.sql).toContain('FOR NO KEY UPDATE');
      expect(lock!.values).toEqual([row.id]);
      expect(update!.sql).toContain('expires_at = ?');
      expect(update!.sql).toContain('revoked_at IS NULL AND expires_at > clock_timestamp()');
      expect(update!.values).toContain(expiresAt);
    },
  );

  it.each(rotations)('%s reports a session that ended meanwhile', async (_, rotate) => {
    const { repository } = setupRotation(0);
    await expect(rotate(repository)).resolves.toBe(false);
  });
});

describe('a session of an account closed during the sign-in (UL-565)', () => {
  it.each([
    ['any proof', (repository: SessionRepository) => repository.createIfUserActive(row)],
    [
      'a password',
      (repository: SessionRepository) =>
        repository.createIfPasswordUnchanged(row, 'hash', undefined, null),
    ],
  ])('is not written after %s', async (_name, create) => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      session: { create: vi.fn() },
    };
    const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) };

    await expect(create(new SessionRepository(prisma as unknown as PrismaService))).resolves.toBe(
      false,
    );

    expect(tx.$queryRaw).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining([expect.stringContaining('deactivated_at IS NULL FOR UPDATE')]),
      row.userId,
    );
    expect(tx.session.create).not.toHaveBeenCalled();
  });
});

describe('a revoke ends the calls of the sessions it ended (UL-1098)', () => {
  const now = new Date('2026-12-31T00:00:00.000Z');
  const USER = row.userId;

  function setupRevoke(ended: string[]) {
    const order: string[] = [];
    const tx = {
      $queryRaw: vi.fn((strings: TemplateStringsArray) => {
        order.push(strings.join('?'));
        return Promise.resolve([]);
      }),
      session: {
        updateManyAndReturn: vi.fn(() => {
          order.push('revoke');
          return Promise.resolve(ended.map((id) => ({ id })));
        }),
      },
    };
    const prisma = { $transaction: (work: (client: unknown) => unknown) => work(tx) };
    const endCalls = vi.fn(() => {
      order.push('calls');
      return Promise.resolve();
    });
    const repository = new SessionRepository(prisma as unknown as PrismaService);
    return { order, tx, endCalls, repository };
  }

  it('locks the user, then revokes, then ends the calls, all in one transaction', async () => {
    const { order, tx, endCalls, repository } = setupRevoke([row.id]);

    await expect(repository.revokeOwned(row.id, USER, now, endCalls)).resolves.toEqual({
      count: 1,
    });

    expect(order).toEqual([
      'SELECT 1 AS locked FROM users WHERE id = ?::uuid FOR NO KEY UPDATE',
      'revoke',
      'calls',
    ]);
    expect(tx.$queryRaw).toHaveBeenCalledExactlyOnceWith(expect.anything(), USER);
    expect(tx.session.updateManyAndReturn).toHaveBeenCalledExactlyOnceWith({
      where: { id: row.id, userId: USER, revokedAt: null },
      data: { revokedAt: now },
      select: { id: true },
    });
    expect(endCalls).toHaveBeenCalledExactlyOnceWith(tx, [row.id]);
  });

  it('ends the calls of all the others, never of the session that is kept', async () => {
    const { tx, endCalls, repository } = setupRevoke(['a', 'b']);

    await expect(repository.revokeOtherOwned(USER, row.id, now, endCalls)).resolves.toEqual([
      'a',
      'b',
    ]);

    expect(tx.session.updateManyAndReturn).toHaveBeenCalledExactlyOnceWith({
      where: { id: { not: row.id }, expiresAt: { gt: now }, userId: USER, revokedAt: null },
      data: { revokedAt: now },
      select: { id: true },
    });
    expect(endCalls).toHaveBeenCalledExactlyOnceWith(tx, ['a', 'b']);
  });

  it('ends nothing when the session had already ended', async () => {
    const { endCalls, repository } = setupRevoke([]);
    await expect(repository.revokeOwned(row.id, USER, now, endCalls)).resolves.toEqual({
      count: 0,
    });
    expect(endCalls).not.toHaveBeenCalled();
  });

  it('fails as a whole when the end of the calls cannot be recorded', async () => {
    const { endCalls, repository } = setupRevoke([row.id]);
    endCalls.mockRejectedValue(new Error('no outbox'));
    await expect(repository.revokeOwned(row.id, USER, now, endCalls)).rejects.toThrow('no outbox');
  });
});

it('every transaction that ends sessions and calls may wait for the voice worker (UL-1098)', async () => {
  const $transaction = vi.fn().mockResolvedValue([]);
  const prisma = { $transaction } as unknown as PrismaService;
  const none = () => Promise.resolve();
  await new SessionRepository(prisma).revokeOwned(row.id, row.userId, new Date(), none);
  await new PasswordResetRepository(prisma).consume('token', 'hash', none, none);
  await new TwoFactorRepository(prisma).enable(row.userId, 1, 1, [], row.id, none);
  await new TwoFactorRecoveryRepository(prisma).complete(row.id, none);
  expect($transaction.mock.calls.map((call) => call[1] as unknown)).toEqual(
    Array(4).fill({ timeout: REVOKE_TIMEOUT_MS }),
  );
});
