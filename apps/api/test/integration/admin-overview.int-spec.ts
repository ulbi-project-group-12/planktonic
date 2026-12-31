// The admin overview on a real app and database (UL-564): counters, the users list and a user's
// card for a platform admin in Admin Mode only, with no message text and no secret in any answer,
// and one journal record for each card and list page read.
import { randomUUID } from 'node:crypto';
import {
  AdminStatsResponseSchema,
  AdminUserDetailsResponseSchema,
  type AdminUsersResponse,
  AdminUsersResponseSchema,
} from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const app = () => stand.apps[0]!;

// The stand's reset empties system_settings; the impersonation test reads the switch from it.
beforeEach(async () => {
  await app().get(SettingsService).reload();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_ID = '01936b2e-0000-7000-8000-00000000dead';
const MARKER = 'zq-message-text-marker';
const SECRETS = {
  passwordHash: '$argon2id$v=19$zq-password-hash-marker',
  totpSecretEncrypted: 'zq-totp-secret-marker',
  refreshTokenHash: 'zq-refresh-hash-marker',
  publicKey: 'zq-public-key-marker',
  credentialId: 'zq-credential-marker',
} as const;

async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
  };
}

function createUser(name: string, extra: Record<string, unknown> = {}) {
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name.toLowerCase().replaceAll(' ', '.')}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true, email: true },
  });
}

async function admin() {
  const user = await createUser('Support', {
    totpEnabledAt: new Date(),
    platformRole: PlatformRole.PLATFORM_ADMIN,
  });
  const header = await authorization(app(), user.id);
  const sessionId = await openAdminMode(stand.prisma, header);
  return { id: user.id, header, sessionId };
}

function session(userId: string, lastUsedAt: Date, extra: Record<string, unknown> = {}) {
  return stand.prisma.session.create({
    data: {
      userId,
      lastUsedAt,
      expiresAt: new Date(Date.now() + DAY_MS),
      refreshTokenHash: `${SECRETS.refreshTokenHash}-${randomUUID()}`,
      ...extra,
    },
    select: { id: true },
  });
}

/** A workspace the user owns, with a channel and one message whose text is the marker. */
async function workspaceWithMessage(ownerId: string) {
  const slug = `ovw-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: { name: slug, slug, members: { create: [{ userId: ownerId, role: 'OWNER' }] } },
    select: { id: true, slug: true, name: true },
  });
  const channel = await stand.prisma.channel.create({
    data: { type: 'DM', createdById: ownerId, workspaceId: workspace.id },
    select: { id: true },
  });
  const message = (seq: bigint, extra: Record<string, unknown> = {}) =>
    stand.prisma.message.create({
      data: {
        channelId: channel.id,
        authorId: ownerId,
        seq,
        clientMsgId: randomUUID(),
        body: MARKER,
        bodyText: MARKER,
        ...extra,
      },
    });
  await message(1n);
  return { ...workspace, channelId: channel.id, message };
}

function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...allKeys(inner)]);
}

const views = () => stand.prisma.auditLog.findMany({ where: { action: 'admin.user.view' } });
const lists = () =>
  stand.prisma.auditLog.findMany({
    where: { action: 'admin.user.list' },
    orderBy: { id: 'asc' },
  });

async function list(auth: string, query = ''): Promise<AdminUsersResponse> {
  const response = await call('GET', `/admin/users${query}`, auth);
  expect(response.status, response.text).toBe(200);
  return AdminUsersResponseSchema.parse(response.body);
}

const names = (page: AdminUsersResponse) => page.items.map((user) => user.name);

const paths = (userId: string) => ['/admin/stats', '/admin/users', `/admin/users/${userId}`];

describe('no text and no secret in any answer', () => {
  it('shows neither a message nor a hash, token or key', async () => {
    const support = await admin();
    const user = await createUser('Target', {
      passwordHash: SECRETS.passwordHash,
      totpSecretEncrypted: SECRETS.totpSecretEncrypted,
      totpEnabledAt: new Date(),
    });
    await session(user.id, new Date());
    await stand.prisma.passkey.create({
      data: {
        userId: user.id,
        credentialId: SECRETS.credentialId,
        publicKey: Buffer.from(SECRETS.publicKey),
        backedUp: false,
        name: 'key',
      },
    });
    await workspaceWithMessage(user.id);

    for (const path of paths(user.id)) {
      const response = await call('GET', path, support.header);
      expect(response.status, path).toBe(200);
      for (const marker of [MARKER, ...Object.values(SECRETS)]) {
        expect(response.text, path).not.toContain(marker);
      }
      const keys = allKeys(response.body);
      for (const key of ['body', 'bodyText', 'text', 'question', 'title', 'passwordHash']) {
        expect(keys, path).not.toContain(key);
      }
    }
  });
});

describe('access', () => {
  it('answers 404 to an ordinary user, the same as for a route that does not exist', async () => {
    const user = await createUser('Ordinary', { totpEnabledAt: new Date() });
    const header = await authorization(app(), user.id);
    await openAdminMode(stand.prisma, header);

    const missing = await call('GET', '/admin/no-such-route', header);
    expect(missing.status).toBe(404);
    for (const path of [...paths(DEFAULT_AUTHOR_ID), '/admin/users?q=a', '/admin/users/nope']) {
      const response = await call('GET', path, header);
      expect(response.status, path).toBe(404);
      expect(response.body, path).toEqual({ ...missing.body, message: `Cannot GET /api${path}` });
    }
    expect(await views()).toHaveLength(0);
    expect(await lists()).toHaveLength(0);
  });

  it('answers 401 without a token', async () => {
    for (const path of paths(DEFAULT_AUTHOR_ID)) {
      const response = await call('GET', path, null);
      expect(response.status, path).toBe(401);
      // The body the OpenAPI document declares for it: the filter adds the code.
      expect(response.body, path).toEqual({
        statusCode: 401,
        code: 'auth.unauthorized',
        message: 'Unauthorized',
      });
    }
  });

  it('needs 2FA and an open Admin Mode from an admin', async () => {
    const support = await admin();
    await stand.prisma.session.update({
      where: { id: support.sessionId },
      data: { adminModeUntil: new Date(Date.now() - 1) },
    });
    for (const path of paths(DEFAULT_AUTHOR_ID)) {
      const response = await call('GET', path, support.header);
      expect(response.status, path).toBe(403);
      expect(response.body.code, path).toBe('platform.admin_mode_required');
    }

    await openAdminMode(stand.prisma, support.header);
    await stand.prisma.user.update({ where: { id: support.id }, data: { totpEnabledAt: null } });
    for (const path of paths(DEFAULT_AUTHOR_ID)) {
      const response = await call('GET', path, support.header);
      expect(response.status, path).toBe(403);
      expect(response.body.code, path).toBe('platform.two_factor_required');
    }
    expect(await views()).toHaveLength(0);
  });

  it('refuses an impersonation session', async () => {
    const support = await admin();
    const user = await createUser('Target');
    const started = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'cannot see the board',
      ticketRef: 'SUP-1',
    });
    const exchanged = await call('POST', '/auth/impersonation/exchange', null, {
      handoff: started.body.handoff as string,
    });
    expect(exchanged.status, exchanged.text).toBe(200);
    const header = `Bearer ${exchanged.body.accessToken as string}`;

    for (const path of paths(user.id)) {
      const response = await call('GET', path, header);
      expect(response.status, path).toBe(403);
      expect(response.body.code, path).toBe('impersonation.forbidden');
    }
    expect(await views()).toHaveLength(0);
  });
});

describe('caching', () => {
  it('forbids storing any answer', async () => {
    const support = await admin();
    for (const path of paths(support.id)) {
      const response = await fetch(`${await app().getUrl()}/api${path}`, {
        headers: { authorization: support.header },
      });
      expect(response.status, path).toBe(200);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
    }
  });
});

describe('GET /admin/stats', () => {
  it('counts users, their activity, messages of the last day and the size of ready files', async () => {
    const support = await admin();
    const active = await createUser('Active');
    const older = await createUser('Older', { deactivatedAt: new Date() });
    const stale = await createUser('Stale', { emailVerifiedAt: null });
    const impersonated = await createUser('Impersonated');
    await session(active.id, new Date(), { revokedAt: new Date() });
    await session(active.id, new Date());
    await session(older.id, new Date(Date.now() - 8 * DAY_MS));
    await session(stale.id, new Date(Date.now() - 31 * DAY_MS));
    // An admin's visit as the user is not the user's activity.
    await session(impersonated.id, new Date(), {
      impersonatorId: support.id,
      parentSessionId: support.sessionId,
      refreshTokenHash: null,
    });
    const workspace = await workspaceWithMessage(active.id);
    await workspace.message(2n, { createdAt: new Date(Date.now() - 2 * DAY_MS) });
    await workspace.message(3n, { deletedAt: new Date() });
    for (const [size, status] of [
      [1000, 'READY'],
      [234, 'READY'],
      [5000, 'PENDING'],
      [7000, 'REJECTED'],
    ] as const) {
      await stand.prisma.file.create({
        data: {
          workspaceId: workspace.id,
          channelId: workspace.channelId,
          uploaderId: active.id,
          storageKey: randomUUID(),
          name: 'f',
          size,
          mime: 'text/plain',
          status,
        },
      });
    }

    const response = await call('GET', '/admin/stats', support.header);

    expect(response.status, response.text).toBe(200);
    expect(AdminStatsResponseSchema.parse(response.body)).toMatchObject({
      workspaces: { total: 1 },
      // With the stand's default user and the admin (whose session is fresh).
      users: { total: 6, active7d: 2, active30d: 3, deactivated: 1, unverifiedEmail: 1 },
      messages: { last24h: 1 },
      files: { readyBytes: '1234' },
    });
  });
});

describe('GET /admin/users', () => {
  it('searches name and email in any case, taking % and _ literally', async () => {
    const support = await admin();
    await createUser('Percent', { email: 'a%b@users.invalid' });
    await createUser('Under', { email: 'a_b@users.invalid' });
    await createUser('Plain', { email: 'axb@users.invalid' });
    await createUser('Back\\slash');
    await createUser('Жанна Ёжикова');

    const search = (q: string) => list(support.header, `?q=${encodeURIComponent(q)}&sort=name`);

    expect(names(await search('A%B@'))).toEqual(['Percent']);
    expect(names(await search('a_b'))).toEqual(['Under']);
    expect(names(await search('XB@USERS'))).toEqual(['Plain']);
    expect(names(await search('pLaI'))).toEqual(['Plain']);
    expect(names(await search('жАННА ё'))).toEqual(['Жанна Ёжикова']);
    expect(names(await search('k\\s'))).toEqual(['Back\\slash']);
    expect((await search('%%')).total).toBe(0);
    expect(names(await search("' OR 1=1 --"))).toEqual([]);
    expect((await call('GET', '/admin/users?q=a', support.header)).status).toBe(400);
    expect((await call('GET', '/admin/users?q=ab%00', support.header)).status).toBe(400);
  });

  it('filters by status, confirmed email and 2FA, alone and together', async () => {
    const support = await admin();
    await createUser('Gone', { deactivatedAt: new Date() });
    await createUser('Unconfirmed', { emailVerifiedAt: null });

    const filtered = (query: string) => list(support.header, `?sort=name&${query}`);

    expect(names(await filtered('status=deactivated'))).toEqual(['Gone']);
    expect(names(await filtered('status=active'))).toEqual(['Support', 'test-user', 'Unconfirmed']);
    expect(names(await filtered('emailVerified=false'))).toEqual(['Unconfirmed']);
    expect(names(await filtered('emailVerified=true'))).toEqual(['Gone', 'Support', 'test-user']);
    expect(names(await filtered('twoFactor=true'))).toEqual(['Support']);
    expect(names(await filtered('twoFactor=false'))).toEqual(['Gone', 'test-user', 'Unconfirmed']);
    expect((await filtered('twoFactor=false&status=active&emailVerified=true')).total).toBe(1);
  });

  it('sorts and pages without losing or repeating anyone', async () => {
    const support = await admin();
    // Same name twice: the id breaks the tie.
    const bob = await createUser('bob');
    const alice = await createUser('Alice');
    await createUser('bob');
    await session(bob.id, new Date(Date.now() - 2 * DAY_MS));
    await session(alice.id, new Date(Date.now() - DAY_MS));
    await workspaceWithMessage(alice.id);

    expect(names(await list(support.header))).toEqual([
      'bob',
      'Alice',
      'bob',
      'Support',
      'test-user',
    ]);
    expect(names(await list(support.header, '?sort=name'))).toEqual([
      'Alice',
      'bob',
      'bob',
      'Support',
      'test-user',
    ]);
    const recent = await list(support.header, '?sort=lastActive');
    // The admin's own session is the freshest; users without a session come last.
    expect(names(recent)).toEqual(['Support', 'Alice', 'bob', 'bob', 'test-user']);
    expect(recent.items[1]).toMatchObject({ workspaceCount: 1, emailVerified: true });
    expect(recent.items[4]).toMatchObject({ lastActiveAt: null, workspaceCount: 0 });

    for (const sort of ['newest', 'name', 'lastActive']) {
      const all = (await list(support.header, `?sort=${sort}`)).items.map((user) => user.id);
      const paged: string[] = [];
      for (let offset = 0; offset < 5; offset += 2) {
        const page = await list(support.header, `?sort=${sort}&limit=2&offset=${String(offset)}`);
        expect(page.total).toBe(5);
        paged.push(...page.items.map((user) => user.id));
      }
      expect(paged, sort).toEqual(all);
    }
  });

  it('journals each answered page with its ids, without the search text', async () => {
    const support = await admin();
    const user = await createUser('Target');

    await list(support.header, `?q=${encodeURIComponent(user.email)}`);
    await list(support.header, '?q=nobody-at-all');
    await list(support.header, '?sort=name&limit=1&status=active');

    const records = await lists();
    expect(records.map((record) => record.meta)).toEqual([
      { userIds: [user.id], searched: true, filters: {}, sort: 'newest', offset: 0, limit: 50 },
      { userIds: [], searched: true, filters: {}, sort: 'newest', offset: 0, limit: 50 },
      {
        userIds: [support.id],
        searched: false,
        filters: { status: 'active' },
        sort: 'name',
        offset: 0,
        limit: 1,
      },
    ]);
    expect(records[0]).toMatchObject({
      actorKind: 'USER',
      actorUserId: support.id,
      sessionId: support.sessionId,
    });
    for (const text of [user.email, 'nobody-at-all']) {
      expect(JSON.stringify(records)).not.toContain(text);
    }
  });

  it('gives out no user when the record cannot be written', async () => {
    const support = await admin();
    const user = await createUser('Target');
    const spy = vi
      .spyOn(app().get(AuditRepository), 'insert')
      .mockRejectedValueOnce(new Error('audit write failed'));
    try {
      const response = await call('GET', '/admin/users', support.header);

      expect(response.status).toBe(500);
      expect(response.text).not.toContain(user.email);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GET /admin/users/:userId', () => {
  it('shows the card with the exact set of fields and journals every read', async () => {
    const support = await admin();
    const user = await createUser('Target', { passwordHash: SECRETS.passwordHash, locale: 'ru' });
    const workspace = await workspaceWithMessage(user.id);
    await stand.prisma.externalAccount.create({
      data: { userId: user.id, provider: 'github', providerAccountId: '7', providerLogin: 'octo' },
    });
    await stand.prisma.passkey.create({
      data: {
        userId: user.id,
        credentialId: SECRETS.credentialId,
        publicKey: Buffer.from(SECRETS.publicKey),
        backedUp: false,
        name: 'key',
      },
    });
    const live = await session(user.id, new Date(Date.now() - DAY_MS));
    const lastOwnUse = new Date(Date.now() - 60_000);
    await session(user.id, lastOwnUse, { revokedAt: new Date() });
    await session(user.id, new Date(Date.now() - 3 * DAY_MS), { expiresAt: new Date(0) });
    // A live and fresher session an admin opened as the user: neither listed nor their activity.
    await session(user.id, new Date(), {
      impersonatorId: support.id,
      parentSessionId: support.sessionId,
      refreshTokenHash: null,
    });

    const response = await call('GET', `/admin/users/${user.id}`, support.header);

    expect(response.status, response.text).toBe(200);
    const card = AdminUserDetailsResponseSchema.strict().parse(response.body);
    expect([...new Set(allKeys(response.body))].sort()).toEqual(
      [
        'createdAt',
        'current',
        'deactivatedAt',
        'deactivationReason',
        'email',
        'emailVerified',
        'expiresAt',
        'id',
        'lastActiveAt',
        'lastUsedAt',
        'locale',
        'login',
        'name',
        'passkeys',
        'password',
        'platformRole',
        'provider',
        'providers',
        'role',
        'sessions',
        'signIn',
        'slug',
        'twoFactorEnabled',
        'tz',
        'workspaceCount',
        'workspaces',
      ].sort(),
    );
    expect(card).toMatchObject({
      id: user.id,
      locale: 'ru',
      workspaceCount: 1,
      signIn: {
        password: true,
        passkeys: 1,
        providers: [{ provider: 'github', login: 'octo' }],
        twoFactorEnabled: false,
      },
      workspaces: [{ id: workspace.id, slug: workspace.slug, name: workspace.name, role: 'OWNER' }],
    });
    // Only the live session is listed; the revoked one still counts as activity.
    expect(card.sessions.map((row) => [row.id, row.current])).toEqual([[live.id, false]]);
    expect(card.lastActiveAt).toBe(lastOwnUse.toISOString());
    const listed = await list(support.header, `?q=${encodeURIComponent(card.email)}`);
    expect(listed.items.map((item) => item.lastActiveAt)).toEqual([lastOwnUse.toISOString()]);

    // Each read is a record of its own, the same card again included.
    await call('GET', `/admin/users/${user.id}`, support.header);
    const records = await views();
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      actorUserId: support.id,
      sessionId: support.sessionId,
      subjectUserId: user.id,
    });
    expect(records[0]).toMatchObject({
      actorKind: 'USER',
      actorUserId: support.id,
      sessionId: support.sessionId,
      subjectUserId: user.id,
      targetType: 'user',
      targetId: user.id,
    });
    expect(records[0]!.ip).not.toBeNull();
  });

  it('opens for a deactivated user with nothing else, and marks the own session', async () => {
    const support = await admin();
    const user = await createUser('Empty', { deactivatedAt: new Date() });

    const empty = await call('GET', `/admin/users/${user.id}`, support.header);
    expect(AdminUserDetailsResponseSchema.parse(empty.body)).toMatchObject({
      lastActiveAt: null,
      signIn: { password: false, passkeys: 0, providers: [] },
      workspaces: [],
      sessions: [],
    });

    const own = await call('GET', `/admin/users/${support.id}`, support.header);
    expect(AdminUserDetailsResponseSchema.parse(own.body).sessions).toMatchObject([
      { id: support.sessionId, current: true },
    ]);
  });

  it('answers 404 for an unknown user and 400 for a bad id, journaling nothing', async () => {
    const support = await admin();

    const unknown = await call('GET', `/admin/users/${UNKNOWN_ID}`, support.header);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('admin.user_not_found');
    expect((await call('GET', '/admin/users/nope', support.header)).status).toBe(400);
    expect(await views()).toHaveLength(0);
  });
});
