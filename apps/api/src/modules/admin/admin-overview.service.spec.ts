import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../core/audit/audit.service.js';
import type { AdminOverviewRepository } from './admin-overview.repository.js';
import { AdminOverviewService } from './admin-overview.service.js';

const USER_ID = '01936b2e-0000-7000-8000-000000000001';
const SESSION_ID = '01936b2e-0000-7000-8000-000000000002';
const caller = {
  userId: '01936b2e-0000-7000-8000-000000000003',
  sessionId: SESSION_ID,
  request: { requestId: 'req-1', ip: null, userAgent: null },
};

const row = {
  id: USER_ID,
  name: 'Ada',
  email: 'ada@example.com',
  emailVerifiedAt: null,
  deactivatedAt: null,
  totpEnabledAt: null,
  platformRole: null,
  lastActiveAt: null,
  workspaceCount: 0,
};

const TX = { name: 'transaction' };

function card(passwordHash: string) {
  return {
    ...row,
    deactivationReason: null,
    tz: 'UTC',
    locale: null,
    passwordHash,
    passkeys: 0,
    providers: [],
    memberships: [],
    sessions: [
      { id: SESSION_ID, createdAt: new Date(0), lastUsedAt: new Date(0), expiresAt: new Date(1) },
    ],
  };
}

function setup(found: ReturnType<typeof card> | null, rows: (typeof row)[] = [row]) {
  const record = vi.fn().mockResolvedValue({ id: 'audit' });
  const repository = {
    transaction: (work: (tx: unknown) => unknown) => Promise.resolve(work(TX)),
    user: vi.fn().mockResolvedValue(found),
    users: vi.fn().mockResolvedValue({ rows, total: rows.length }),
  };
  const service = new AdminOverviewService(
    repository as unknown as AdminOverviewRepository,
    { record } as unknown as AuditService,
  );
  return { service, record };
}

describe('AdminOverviewService', () => {
  it('maps a user who never signed in', async () => {
    const { service } = setup(null);

    const page = await service.users({ sort: 'newest', offset: 0, limit: 50 }, caller);

    expect(page).toEqual({
      items: [
        {
          id: USER_ID,
          name: 'Ada',
          email: 'ada@example.com',
          emailVerified: false,
          deactivatedAt: null,
          twoFactorEnabled: false,
          platformRole: null,
          lastActiveAt: null,
          workspaceCount: 0,
        },
      ],
      total: 1,
    });
  });

  it.each([
    ['$argon2id$v=19$fake', true],
    ['!', false],
  ])('says whether there is a password, never the hash (%s)', async (hash, password) => {
    const { service } = setup(card(hash));

    const found = await service.user(USER_ID, caller);

    expect(found.signIn.password).toBe(password);
    expect(found).not.toHaveProperty('passwordHash');
    expect(found.sessions[0]!.current).toBe(true);
  });

  it('journals a page with the ids it shows, and never the search text', async () => {
    const { service, record } = setup(null);

    await service.users(
      { q: 'ada@example.com', status: 'active', sort: 'name', offset: 0, limit: 50 },
      caller,
    );

    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor: { kind: 'user', userId: caller.userId, sessionId: SESSION_ID },
      action: 'admin.user.list',
      request: caller.request,
      meta: {
        userIds: [USER_ID],
        searched: true,
        filters: { status: 'active', emailVerified: undefined, twoFactor: undefined },
        sort: 'name',
        offset: 0,
        limit: 50,
      },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('ada@');
  });

  it('journals an empty page too', async () => {
    const { service, record } = setup(null, []);

    await service.users({ sort: 'newest', offset: 0, limit: 50 }, caller);

    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0]![1]).toMatchObject({ meta: { userIds: [], searched: false } });
  });

  it('shows no page when its record cannot be written', async () => {
    const { service, record } = setup(null);
    record.mockRejectedValue(new Error('audit write failed'));

    await expect(service.users({ sort: 'newest', offset: 0, limit: 50 }, caller)).rejects.toThrow(
      'audit write failed',
    );
  });

  it('journals the card read in the transaction of the read', async () => {
    const { service, record } = setup(card('!'));

    await service.user(USER_ID, caller);

    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      actor: { kind: 'user', userId: caller.userId, sessionId: SESSION_ID },
      action: 'admin.user.view',
      target: { type: 'user', id: USER_ID },
      subjectUserId: USER_ID,
      request: caller.request,
    });
  });

  it('shows no card when its record cannot be written', async () => {
    const { service, record } = setup(card('!'));
    record.mockRejectedValue(new Error('audit write failed'));

    await expect(service.user(USER_ID, caller)).rejects.toThrow('audit write failed');
  });

  it('writes no record for an unknown user', async () => {
    const { service, record } = setup(null);

    await expect(service.user(USER_ID, caller)).rejects.toMatchObject({ status: 404 });
    expect(record).not.toHaveBeenCalled();
  });
});
