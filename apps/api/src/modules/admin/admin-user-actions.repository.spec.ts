import { expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { AdminUserActionsRepository } from './admin-user-actions.repository.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000004';
const NOW = new Date('2026-12-31T06:00:00.000Z');

function setup() {
  const deleteMany = () => vi.fn().mockResolvedValue({ count: 1 });
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    session: { updateManyAndReturn: vi.fn().mockResolvedValue([]) },
    passwordResetToken: { deleteMany: deleteMany() },
    signInLink: { deleteMany: deleteMany() },
    twoFactorLoginChallenge: { deleteMany: deleteMany() },
    twoFactorRecovery: { update: vi.fn().mockResolvedValue({}) },
  };
  return { tx, repository: new AdminUserActionsRepository({} as PrismaService) };
}

it('locks the row for a change of the user', async () => {
  const { tx, repository } = setup();
  await expect(repository.lockUser(tx as never, USER_ID)).resolves.toBeNull();
  expect(tx.$queryRaw).toHaveBeenCalledExactlyOnceWith(
    expect.arrayContaining([expect.stringContaining('FOR NO KEY UPDATE')]),
    USER_ID,
  );
});

it('locks the admin, then the session of the request, and reads both after the waits', async () => {
  const { tx, repository } = setup();
  const row = { platformRole: null, totpEnabledAt: null, adminModeUntil: null };
  tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([row]);

  await expect(repository.lockCaller(tx as never, 'admin', 'session')).resolves.toBe(row);

  const [user, session, read] = tx.$queryRaw.mock.calls.map(([sql]) => (sql as string[]).join('?'));
  expect(user).toMatch(/FROM users .*FOR SHARE/);
  expect(session).toMatch(/FROM sessions\s[^]*FOR SHARE/);
  expect(read).toContain('expires_at > clock_timestamp()');
  expect(read).not.toContain('FOR SHARE');
  await expect(repository.lockCaller(tx as never, 'admin', 'session')).resolves.toBeNull();
});

it('revokes every open session, an expired one too, and counts the live ones', async () => {
  const { tx, repository } = setup();
  tx.session.updateManyAndReturn.mockResolvedValue([
    { id: 'live', expiresAt: new Date(NOW.getTime() + 1) },
    { id: 'expired', expiresAt: NOW },
  ]);

  await expect(repository.revokeSessions(tx as never, USER_ID, NOW)).resolves.toEqual({
    ids: ['live', 'expired'],
    live: 1,
  });
  expect(tx.session.updateManyAndReturn).toHaveBeenCalledExactlyOnceWith({
    where: { userId: USER_ID, revokedAt: null },
    data: { revokedAt: NOW },
    select: { id: true, expiresAt: true },
  });
});

it('drops all three kinds of started sign-in', async () => {
  const { tx, repository } = setup();
  await repository.deleteStartedSignIns(tx as never, USER_ID);
  for (const [table, open] of [
    [tx.passwordResetToken, { usedAt: null }],
    [tx.signInLink, { usedAt: null }],
    [tx.twoFactorLoginChallenge, { consumedAt: null }],
  ] as const) {
    expect(table.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: USER_ID, ...open },
    });
  }
});
