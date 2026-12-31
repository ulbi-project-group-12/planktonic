import { HttpException, Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { LockedUser } from './admin-user-actions.repository.js';
import { AdminUserActionsService } from './admin-user-actions.service.js';

const USER_ID = '01936b2e-0000-7000-8000-000000000001';
const LIVE = '01936b2e-0000-7000-8000-000000000011';
const ENDED_BEFORE = '01936b2e-0000-7000-8000-000000000012';
const AUDIT_ID = '01936b2e-0000-7000-8000-000000000020';
const REASON = 'Spam in public channels';
const EMAIL = 'ada@example.com';
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: '01936b2e-0000-7000-8000-000000000002',
  request: { requestId: 'req-1', ip: null, userAgent: null },
};
const TX = { name: 'transaction' };

const active: LockedUser = {
  id: USER_ID,
  email: EMAIL,
  locale: 'ru',
  deactivatedAt: null,
  platformRole: null,
};
const banned: LockedUser = { ...active, deactivatedAt: new Date('2026-12-01T00:00:00.000Z') };

/** Every step in the order it ran; `commit` is where the transaction ends. */
let steps: string[];

function setup(user: LockedUser | null, { live = [LIVE], mail = true } = {}) {
  const step =
    <T>(name: string, value: T) =>
    () => {
      steps.push(name);
      return Promise.resolve(value);
    };
  const repository = {
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const result = await work(TX);
      steps.push('commit');
      return result;
    },
    lockUser: vi.fn(step('lock', user)),
    setDeactivated: vi.fn(step('set', undefined)),
    revokeSessions: vi.fn(step('revoke', { ids: live, live: live.length })),
    listRevokedSessionIds: vi.fn(() => Promise.resolve([...live, ENDED_BEFORE])),
    deleteStartedSignIns: vi.fn(step('delete sign-ins', undefined)),
    cancelRecoveries: vi.fn(step('cancel recoveries', undefined)),
  };
  const overview = {
    user: vi.fn(() =>
      Promise.resolve({
        id: USER_ID,
        name: 'Ada',
        email: EMAIL,
        emailVerifiedAt: null,
        deactivatedAt: null,
        deactivationReason: null,
        totpEnabledAt: null,
        platformRole: null,
        lastActiveAt: null,
        workspaceCount: 0,
        tz: 'UTC',
        locale: 'ru',
        passwordHash: '!',
        passkeys: 0,
        providers: [],
        memberships: [],
        sessions: [],
      }),
    ),
  };
  const audit = { record: vi.fn(step('audit', { id: AUDIT_ID })) };
  const outbox = { add: vi.fn(step('outbox', undefined)) };
  const sockets = { disconnectSession: vi.fn((id: string) => void steps.push(`disconnect ${id}`)) };
  const impersonations = {
    endAllInto: vi.fn(() => {
      steps.push('end support sign-ins');
      return Promise.resolve(() => void steps.push('announce support sign-ins'));
    }),
  };
  const voice = {
    recordEverywhere: vi.fn(step('voice record', undefined)),
    rotateEverywhere: vi.fn(step('voice rotate', undefined)),
  };
  const ai = { cancelAllOf: vi.fn(step('ai cancel', undefined)) };
  const letters = { enabled: mail, send: vi.fn(step('mail', true)) };
  const service = new AdminUserActionsService(
    repository as never,
    overview as never,
    audit as never,
    outbox as never,
    sockets,
    impersonations as never,
    voice as never,
    ai as never,
    letters as never,
    settingsStub(),
  );
  const log = vi.spyOn(Logger.prototype, 'log').mockReset().mockReturnValue(undefined);
  return { service, repository, audit, outbox, sockets, letters, log };
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof HttpException)) throw new Error('Expected a refusal');
  return [error.getStatus(), (error.getResponse() as { code: string }).code];
}

beforeEach(() => {
  steps = [];
});

describe('AdminUserActionsService', () => {
  it('bans under the lock and reaches what is open only after the commit', async () => {
    const { service, repository, audit, outbox, letters, log } = setup(active);

    await service.ban(USER_ID, REASON, caller);

    expect(steps).toEqual([
      'lock',
      'set',
      'end support sign-ins',
      'revoke',
      'outbox',
      'delete sign-ins',
      'cancel recoveries',
      'audit',
      'voice record',
      'commit',
      `disconnect ${LIVE}`,
      `disconnect ${ENDED_BEFORE}`,
      'announce support sign-ins',
      'ai cancel',
      'mail',
    ]);
    const closed = { at: expect.any(Date) as Date, reason: REASON };
    expect(repository.setDeactivated).toHaveBeenCalledWith(TX, USER_ID, closed);
    expect(outbox.add).toHaveBeenCalledWith(TX, 'user.sessions_revoked', { sessionIds: [LIVE] });
    expect(audit.record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      action: 'admin.user.ban',
      target: { type: 'user', id: USER_ID },
      subjectUserId: USER_ID,
      reason: REASON,
      request: caller.request,
      before: { deactivatedAt: null },
      after: { deactivatedAt: expect.any(String) as string },
      meta: { revokedSessionCount: 1 },
    });
    expect(letters.send).toHaveBeenCalledWith(
      'account-blocked',
      expect.objectContaining({
        to: EMAIL,
        idempotencyKey: `account-blocked/${AUDIT_ID}`,
        text: expect.stringContaining(REASON) as string,
      }),
    );
    // Neither the admin's words nor an address in the journal's facts or the logs.
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(EMAIL);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Spam|ada@/);
  });

  it('repeats only the closing of what is open for a banned user', async () => {
    const { service, audit, letters } = setup(banned);

    await service.ban(USER_ID, REASON, caller);

    expect(steps).toEqual([
      'lock',
      'commit',
      `disconnect ${LIVE}`,
      `disconnect ${ENDED_BEFORE}`,
      'ai cancel',
    ]);
    expect(audit.record).not.toHaveBeenCalled();
    expect(letters.send).not.toHaveBeenCalled();
  });

  it('unbans with a new voice generation and a letter without the reason', async () => {
    const { service, repository, letters } = setup(banned);

    await service.unban(USER_ID, REASON, caller);

    expect(steps).toEqual(['lock', 'set', 'audit', 'voice rotate', 'commit', 'mail']);
    expect(repository.setDeactivated).toHaveBeenCalledWith(TX, USER_ID, null);
    expect(JSON.stringify(letters.send.mock.calls)).not.toContain(REASON);
  });

  it('changes nothing when an active user is unbanned', async () => {
    const { service } = setup(active);
    await service.unban(USER_ID, REASON, caller);
    expect(steps).toEqual(['lock', 'commit']);
  });

  it('signs out without closing the account or writing a letter', async () => {
    const { service } = setup(active);

    await expect(service.signOut(USER_ID, REASON, caller)).resolves.toEqual({ revokedCount: 1 });

    expect(steps).toEqual([
      'lock',
      'end support sign-ins',
      'revoke',
      'outbox',
      'audit',
      'voice record',
      'voice rotate',
      'commit',
      `disconnect ${LIVE}`,
      `disconnect ${ENDED_BEFORE}`,
      'announce support sign-ins',
    ]);
  });

  it('names the admin in the journal of a cancelled two-factor recovery', async () => {
    const { service, repository, audit } = setup(active);
    const recovery = { id: AUDIT_ID, userId: USER_ID, status: 'PENDING' };
    repository.cancelRecoveries.mockImplementation(((
      _tx: unknown,
      _userId: string,
      record: (tx: unknown, row: typeof recovery) => Promise<unknown>,
    ) => record(TX, recovery)) as never);

    await service.ban(USER_ID, REASON, caller);

    expect(audit.record).toHaveBeenCalledWith(TX, {
      actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      action: 'two_factor.recovery_cancelled',
      target: { type: 'two_factor_recovery', id: AUDIT_ID },
      subjectUserId: USER_ID,
      before: { status: 'PENDING' },
      after: { status: 'CANCELLED' },
      reason: 'account_banned',
      request: caller.request,
    });
  });

  it('closes an expired session too, but does not count it', async () => {
    const { service, repository, outbox } = setup(active);
    repository.revokeSessions.mockResolvedValue({ ids: [LIVE, ENDED_BEFORE], live: 1 });

    await expect(service.signOut(USER_ID, REASON, caller)).resolves.toEqual({ revokedCount: 1 });

    expect(outbox.add).toHaveBeenCalledWith(TX, 'user.sessions_revoked', {
      sessionIds: [LIVE, ENDED_BEFORE],
    });
  });

  it('writes no outbox row when no session was open', async () => {
    const { service, outbox } = setup(active, { live: [] });
    await expect(service.signOut(USER_ID, REASON, caller)).resolves.toEqual({ revokedCount: 0 });
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('says in the journal that no letter went out while mail is off', async () => {
    const { service, audit, letters } = setup(active, { mail: false });

    await service.ban(USER_ID, REASON, caller);

    expect(audit.record).toHaveBeenCalledWith(
      TX,
      expect.objectContaining({ meta: { revokedSessionCount: 1, mailSent: false } }),
    );
    expect(letters.send).not.toHaveBeenCalled();
  });

  it.each(['ban', 'unban', 'signOut'] as const)(
    '%s refuses an unknown user and a platform admin before any write',
    async (action) => {
      const unknown = setup(null);
      expect(await refusal(unknown.service[action](USER_ID, REASON, caller))).toEqual([
        404,
        'admin.user_not_found',
      ]);
      const admin = setup({ ...active, platformRole: 'PLATFORM_ADMIN' });
      expect(await refusal(admin.service[action](USER_ID, REASON, caller))).toEqual([
        403,
        'admin.user_protected',
      ]);
      expect(steps).toEqual(['lock', 'lock']);
    },
  );
});
