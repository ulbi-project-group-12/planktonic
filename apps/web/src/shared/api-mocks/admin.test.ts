import {
  AdminModeResponseSchema,
  AdminStatsResponseSchema,
  AdminUserDetailsResponseSchema,
  AdminUsersResponseSchema,
  AdminWorkspaceDetailsResponseSchema,
  AdminWorkspacesResponseSchema,
  AuditLogExportResponseSchema,
  AuditLogPageResponseSchema,
  SystemSettingSchema,
  SystemSettingsResponseSchema,
  type AuditLogEntry,
  type SystemSetting,
} from '@app/contracts';
import { expect, it } from 'vitest';
import {
  createAdminHandlers,
  MOCK_ADMIN_CODE,
  MOCK_ADMIN_RATE_LIMITED_CODE,
  mockAdminUser,
  mockAdminWorkspace,
} from '.';
import { server } from '../api-mocks-node';

const API = 'http://api.example.invalid';

function adminFetch(path: string, init?: RequestInit) {
  return fetch(`${API}/api${path}`, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

/** The mock's journal only opens once Admin Mode is on — every read goes through this. */
async function enterMode() {
  const response = await adminFetch('/admin/mode', {
    method: 'POST',
    body: JSON.stringify({ code: MOCK_ADMIN_CODE }),
  });
  expect(response.status).toBe(200);
}

const settings = async () =>
  SystemSettingsResponseSchema.parse(await (await adminFetch('/admin/settings')).json());

const setting = async (key: string): Promise<SystemSetting> => {
  const found = (await settings()).settings.find((item) => item.key === key);
  expect(found, `setting ${key}`).toBeDefined();
  return found!;
};

const audit = async (query = '') =>
  AuditLogPageResponseSchema.parse(await (await adminFetch(`/admin/audit${query}`)).json()).entries;

it('answers 404 to every /api/admin/* route for an ordinary user', async () => {
  // The default handler set mocks no platform role, like the api (ADR-0007 §2).
  for (const [method, path] of [
    ['GET', '/admin/mode'],
    ['POST', '/admin/mode'],
    ['GET', '/admin/settings'],
    ['GET', '/admin/audit'],
  ] as const) {
    const response = await adminFetch(path, { method });
    expect(response.status, `${method} ${path}`).toBe(404);
  }
});

it('opens Admin Mode for a platform admin on the right code only', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));

  const closed = AdminModeResponseSchema.parse(await (await adminFetch('/admin/mode')).json());
  expect(closed).toEqual({ active: false, expiresAt: null });
  // The journal is behind the mode, like every platform route.
  expect((await adminFetch('/admin/audit')).status).toBe(403);

  const wrong = await adminFetch('/admin/mode', {
    method: 'POST',
    body: JSON.stringify({ code: '123456' }),
  });
  expect(wrong.status).toBe(403);
  await expect(wrong.json()).resolves.toMatchObject({ code: 'auth.two_factor_invalid' });

  await enterMode();
  const open = AdminModeResponseSchema.parse(await (await adminFetch('/admin/mode')).json());
  expect(open.active).toBe(true);
  expect(Date.parse(open.expiresAt ?? '')).toBeGreaterThan(Date.now());

  const exited = AdminModeResponseSchema.parse(
    await (await adminFetch('/admin/mode', { method: 'DELETE' })).json(),
  );
  expect(exited).toEqual({ active: false, expiresAt: null });
});

it('answers 429 with Retry-After on the rate-limited code', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  const response = await adminFetch('/admin/mode', {
    method: 'POST',
    body: JSON.stringify({ code: MOCK_ADMIN_RATE_LIMITED_CODE }),
  });
  expect(response.status).toBe(429);
  expect(response.headers.get('Retry-After')).toBe('60');
  await expect(response.json()).resolves.toMatchObject({
    code: 'auth.too_many_two_factor_attempts',
  });
});

it('lists every setting with env-only ones read-only and secrets masked', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  const all = (await settings()).settings;
  expect(all.length).toBeGreaterThanOrEqual(20);
  const categories = new Set(all.map((item) => item.category));
  for (const category of ['A', 'B', 'C', 'D', 'H', 'K', 'N']) {
    expect(categories.has(category as SystemSetting['category']), category).toBe(true);
  }

  const smtp = await setting('mail.smtp_url');
  expect(smtp).toMatchObject({
    storage: 'ENV',
    secret: true,
    value: null,
    isSet: true,
    readOnly: true,
    lockedByEnv: true,
  });

  const locked = await setting('files.max_size_mb');
  expect(locked).toMatchObject({ lockedByEnv: true, readOnly: true, source: 'env' });
});

it('updates a setting, journals the change and rolls it back on restore', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  const updated = SystemSettingSchema.parse(
    await (
      await adminFetch('/admin/settings/security.password_breach_check', {
        method: 'PUT',
        body: JSON.stringify({ value: false }),
      })
    ).json(),
  );
  expect(updated).toMatchObject({ value: false, source: 'db', version: 1 });

  const [change] = await audit('?action=settings.update');
  expect(change).toMatchObject({
    action: 'settings.update',
    targetType: 'setting',
    targetId: 'security.password_breach_check',
    before: { overridden: false },
    after: { overridden: true, value: false },
  });

  const restored = SystemSettingSchema.parse(
    await (
      await adminFetch('/admin/settings/restore', {
        method: 'POST',
        body: JSON.stringify({ auditId: change!.id }),
      })
    ).json(),
  );
  // The override is gone: the key resolves to its default again.
  expect(restored).toMatchObject({ value: true, source: 'default', version: null });
  expect(await audit('?action=settings.restore')).toHaveLength(1);
});

it('refuses the change the api refuses', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  const put = (key: string, body: unknown) =>
    adminFetch(`/admin/settings/${key}`, { method: 'PUT', body: JSON.stringify(body) });

  await expect((await put('no.such.key', { value: 1 })).json()).resolves.toMatchObject({
    statusCode: 404,
    code: 'settings.unknown_key',
  });
  await expect((await put('mail.smtp_url', { value: 'x' })).json()).resolves.toMatchObject({
    statusCode: 409,
    code: 'settings.env_only',
  });
  await expect((await put('files.max_size_mb', { value: 1 })).json()).resolves.toMatchObject({
    statusCode: 409,
    code: 'settings.locked_by_env',
  });
  await expect((await put('maintenance.enabled', { value: true })).json()).resolves.toMatchObject({
    statusCode: 400,
    code: 'settings.reason_required',
  });
  await expect(
    (await put('security.password_breach_check', { value: 'yes' })).json(),
  ).resolves.toMatchObject({ statusCode: 400, code: 'settings.invalid_value' });
  // Nothing reads the key (UL-919): the api refuses to save a value that would pretend to work.
  await expect((await put('files.upload_enabled', { value: false })).json()).resolves.toMatchObject(
    { statusCode: 409, code: 'settings.not_applied' },
  );
});

it('restores a not-applied key only to no override, as the api does', async () => {
  const change = (id: string, before: unknown) => ({
    id,
    createdAt: '2026-12-10T10:00:00.000Z',
    actorKind: 'USER' as const,
    actorUserId: null,
    subjectUserId: null,
    impersonationId: null,
    sessionId: null,
    action: 'settings.update',
    targetType: 'setting',
    targetId: 'files.upload_enabled',
    before,
    after: { overridden: true, value: false },
    reason: null,
    requestId: null,
    ip: null,
    userAgent: null,
    meta: null,
  });
  const removal = '019a8f00-0000-7000-8000-000000000201';
  const value = '019a8f00-0000-7000-8000-000000000202';
  server.use(
    ...createAdminHandlers({
      role: 'platform_admin',
      audit: [
        change(removal, { overridden: false }),
        change(value, { overridden: true, value: true }),
      ],
    }),
  );
  await enterMode();
  const restore = (auditId: string) =>
    adminFetch('/admin/settings/restore', { method: 'POST', body: JSON.stringify({ auditId }) });

  await expect((await restore(value)).json()).resolves.toMatchObject({
    statusCode: 409,
    code: 'settings.not_applied',
  });
  const removed = await restore(removal);
  expect(removed.status).toBe(200);
  await expect(removed.json()).resolves.toMatchObject({ source: 'default', version: null });
});

it('filters and pages the journal', async () => {
  server.use(
    ...createAdminHandlers({
      role: 'platform_admin',
      audit: [
        {
          id: '019a8f00-0000-7000-8000-000000000101',
          createdAt: '2026-12-10T10:00:00.000Z',
          actorKind: 'CLI',
          actorUserId: null,
          subjectUserId: null,
          impersonationId: null,
          sessionId: null,
          action: 'platform_role.grant',
          targetType: 'user',
          targetId: 'user-1',
          before: null,
          after: null,
          reason: null,
          requestId: null,
          ip: null,
          userAgent: null,
          meta: null,
        },
        {
          id: '019a8f00-0000-7000-8000-000000000102',
          createdAt: '2026-12-11T10:00:00.000Z',
          actorKind: 'USER',
          actorUserId: '019a8f00-0000-7000-8000-00000000aa01',
          subjectUserId: null,
          impersonationId: null,
          sessionId: null,
          action: 'settings.update',
          targetType: 'setting',
          targetId: 'product.name',
          before: { overridden: false },
          after: { overridden: true, value: 'X' },
          reason: 'test',
          requestId: null,
          ip: null,
          userAgent: null,
          meta: null,
        },
      ],
    }),
  );
  await enterMode();
  // Newest first: admin_mode.enter (just opened), then the two seeded rows.

  const cliOnly = await audit('?actorKind=CLI');
  expect(cliOnly.map((e) => e.action)).toEqual(['platform_role.grant']);

  const settingsOnly = await audit('?action=settings.*');
  expect(settingsOnly.map((e) => e.action)).toEqual(['settings.update']);

  const exact = await audit('?action=admin_mode.enter');
  expect(exact.map((e) => e.action)).toEqual(['admin_mode.enter']);

  // The period compares instants: 11:00+01:00 is 10:00Z, the CLI row's own moment.
  const fromOffset = await audit(
    `?actorKind=CLI&from=${encodeURIComponent('2026-12-10T11:00:00.000+01:00')}`,
  );
  expect(fromOffset.map((e) => e.action)).toEqual(['platform_role.grant']);
  const toOffset = await audit(
    `?actorKind=CLI&to=${encodeURIComponent('2026-12-10T11:00:00.000+01:00')}`,
  );
  expect(toOffset).toEqual([]);

  const firstPage = AuditLogPageResponseSchema.parse(
    await (await adminFetch('/admin/audit?limit=1')).json(),
  );
  expect(firstPage.entries).toHaveLength(1);
  expect(firstPage.nextCursor).not.toBeNull();

  const secondPage = AuditLogPageResponseSchema.parse(
    await (await adminFetch(`/admin/audit?before=${String(firstPage.nextCursor)}`)).json(),
  );
  expect(secondPage.entries.map((e) => e.action)).toEqual([
    'settings.update',
    'platform_role.grant',
  ]);
  expect(secondPage.nextCursor).toBeNull();
});

it('filters the journal by target and exports it as CSV, journaled itself', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();
  await adminFetch('/admin/settings/product.name', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'Renamed' }),
  });

  const byType = await audit('?targetType=setting');
  expect(byType.map((e) => e.targetId)).toEqual(['product.name']);
  expect(await audit('?targetType=setting&targetId=other.key')).toHaveLength(0);
  // A bare targetId is not a filter (same as the api): two rows are already journaled.
  expect(await audit('?targetId=product.name')).toHaveLength(2);

  const response = await adminFetch('/admin/audit/export', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'settings.*', targetType: 'setting' }),
  });
  expect(response.status).toBe(200);
  const { csv, filename } = AuditLogExportResponseSchema.parse(await response.json());
  expect(filename).toMatch(/^audit-\d{4}-\d{2}-\d{2}\.csv$/);
  const lines = csv.trimEnd().split('\r\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('"action"');
  expect(lines[1]).toContain('"settings.update"');
  expect(csv).not.toContain('admin_mode.enter');

  // The export itself is journaled with the filters and the row count.
  const [exported] = await audit('?action=audit.export');
  expect(exported?.meta).toEqual({
    filters: { action: 'settings.*', targetType: 'setting' },
    count: 1,
  });
});

const users = async (query: string) =>
  AdminUsersResponseSchema.parse(await (await adminFetch(`/admin/users${query}`)).json());
const workspaces = async (query: string) =>
  AdminWorkspacesResponseSchema.parse(await (await adminFetch(`/admin/workspaces${query}`)).json());

it('serves the users, workspaces and counters in the shapes of the contract', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  AdminStatsResponseSchema.parse(await (await adminFetch('/admin/stats')).json());
  const [first] = (await users('?sort=name')).items;
  AdminUserDetailsResponseSchema.parse(
    await (await adminFetch(`/admin/users/${first!.id}`)).json(),
  );
  const [workspace] = (await workspaces('')).items;
  AdminWorkspaceDetailsResponseSchema.parse(
    await (await adminFetch(`/admin/workspaces/${workspace!.id}`)).json(),
  );
});

it('filters, sorts and pages the users as the api does', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  expect((await users('?q=ANNA')).items.map((user) => user.name)).toEqual(['Anna Petrova']);
  expect((await users('?status=deactivated')).total).toBe(1);
  expect((await users('?emailVerified=false')).total).toBe(1);
  expect((await users('?twoFactor=true')).total).toBe(1);
  const page = await users('?sort=name&offset=1&limit=1');
  expect(page.total).toBe(3);
  expect(page.items.map((user) => user.name)).toEqual(['Boris Unverified']);
  expect((await adminFetch('/admin/users?q=a')).status).toBe(400);
});

it('pages the workspaces by a cursor that holds a place, as the api does', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  for (const sort of ['newest', 'name', 'members', 'storage']) {
    const all = (await workspaces(`?sort=${sort}`)).items.map((item) => item.name);
    const first = await workspaces(`?sort=${sort}&limit=1`);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const second = await workspaces(`?sort=${sort}&limit=1&cursor=${first.nextCursor!}`);
    expect([first.items[0]!.name, second.items[0]!.name]).toEqual(all);
    expect(second.nextCursor).toBeNull();
  }

  const members = (await workspaces('?sort=members&limit=1')).nextCursor!;
  for (const query of [`sort=name&cursor=${members}`, 'cursor=AAAA']) {
    const refused = await adminFetch(`/admin/workspaces?${query}`);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ issues: [{ path: 'cursor' }] });
  }
});

it('writes the reads to the journal as the api does, and none for a refused one', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  const [workspace] = (await workspaces('?q=acme')).items;
  await adminFetch(`/admin/workspaces/${workspace!.id}`);
  await adminFetch('/admin/users?q=nobody-at-all');
  await adminFetch('/admin/users/nobody');
  await adminFetch('/admin/workspaces/nobody');
  await adminFetch('/admin/workspaces?cursor=AAAA');

  const journal = await adminFetch('/admin/audit');
  const { entries } = (await journal.json()) as { entries: AuditLogEntry[] };
  expect(entries.map((entry) => entry.action).sort()).toEqual([
    'admin.user.list',
    'admin.workspace.list',
    'admin.workspace.view',
    'admin_mode.enter',
  ]);
  expect(JSON.stringify(entries)).not.toMatch(/acme|nobody-at-all/i);
});

it('orders users by name in any case, and ties of last activity by id', async () => {
  server.use(
    ...createAdminHandlers({
      role: 'platform_admin',
      users: [
        mockAdminUser(1, { name: 'bob', lastActiveAt: null }),
        mockAdminUser(2, { name: 'Anna', lastActiveAt: null }),
        mockAdminUser(3, { name: 'anna', lastActiveAt: null }),
      ],
    }),
  );
  await enterMode();
  const names = async (sort: string) => {
    const response = await adminFetch(`/admin/users?sort=${sort}`);
    return ((await response.json()) as { items: { name: string }[] }).items.map((u) => u.name);
  };

  expect(await names('name')).toEqual(['Anna', 'anna', 'bob']);
  expect(await names('lastActive')).toEqual(['anna', 'Anna', 'bob']);
});

it('answers 404 with its code for a record that does not exist', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();

  for (const [path, code] of [
    ['users', 'admin.user_not_found'],
    ['workspaces', 'admin.workspace_not_found'],
  ] as const) {
    const response = await adminFetch(`/admin/${path}/019a8f00-0000-7000-8000-00000000ffff`);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code });
  }
});

it('bans, unbans and signs out as the api does', async () => {
  server.use(
    ...createAdminHandlers({
      role: 'platform_admin',
      users: [mockAdminUser(1), mockAdminUser(2, { platformRole: 'PLATFORM_ADMIN' })],
    }),
  );
  await enterMode();
  const act = async (n: number, action: string, reason = 'Spam') => {
    const response = await adminFetch(`/admin/users/${mockAdminUser(n).id}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  expect((await act(1, 'ban', '  ')).status).toBe(400);
  expect((await act(1, 'ban')).body).toMatchObject({ deactivationReason: 'Spam' });
  // A repeat changes and journals nothing.
  expect((await act(1, 'ban', 'Again')).body).toMatchObject({ deactivationReason: 'Spam' });
  expect((await act(1, 'unban')).body).toMatchObject({ deactivatedAt: null });
  expect((await act(1, 'sign-out')).body).toEqual({ revokedCount: 0 });
  expect((await act(2, 'sign-out')).body).toMatchObject({ code: 'admin.user_protected' });
  expect((await act(3, 'ban')).body).toMatchObject({ code: 'admin.user_not_found' });
  expect(await audit('?action=admin.user.*')).toHaveLength(3);
});

it('counts the blocked and marks the owner after a block and an unblock, once each', async () => {
  server.use(...createAdminHandlers({ role: 'platform_admin' }));
  await enterMode();
  const clara = mockAdminUser(3).id;
  const state = async () => {
    const stats = AdminStatsResponseSchema.parse(await (await adminFetch('/admin/stats')).json());
    const acme = AdminWorkspaceDetailsResponseSchema.parse(
      await (await adminFetch(`/admin/workspaces/${mockAdminWorkspace(1).id}`)).json(),
    );
    return {
      deactivated: stats.users.deactivated,
      owner: acme.owners.find((owner) => owner.id === clara)?.deactivatedAt,
    };
  };
  const act = (action: string) =>
    adminFetch(`/admin/users/${clara}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'Appeal' }),
    });

  await act('unban');
  await act('unban');
  expect(await state()).toEqual({ deactivated: 0, owner: null });
  await act('ban');
  await act('ban');
  expect(await state()).toEqual({ deactivated: 1, owner: expect.any(String) as string });
});
