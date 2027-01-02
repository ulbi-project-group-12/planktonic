// Admin Mode on a real app and database (UL-544, ADR-0007 §4): a platform admin re-enters the
// second factor to open the platform routes for an hour on this session only; entering, leaving
// and a wrong code are journaled; and 2FA cannot be turned off while the account holds the role.
import {
  AdminModeResponseSchema,
  AuditLogExportResponseSchema,
  AuditLogPageResponseSchema,
  LoginResponseSchema,
  TwoFactorSetupConfirmResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const password = 'admin-mode-integration-passphrase';
const HOUR_MS = 60 * 60 * 1000;

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${await stand.apps[0]!.getUrl()}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return api(path, { method: 'POST', body: JSON.stringify(body) }, token);
}

const step = () => Math.floor(Date.now() / 1000 / 30);

function wrongTotp(secret: string): string {
  const valid = new Set([-1, 0, 1].map((offset) => totpAt(secret, step() + offset)));
  for (let value = 0; value < 1_000_000; value += 1) {
    const candidate = String(value).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
  throw new Error('unreachable');
}

interface Admin {
  id: string;
  accessToken: string;
  secret: string;
  recoveryCodes: string[];
}

/**
 * A platform admin made the real way up to the role: register, sign in, set up and confirm TOTP
 * through the API (with the current step), then the role as UL-543's CLI grants it. The next
 * TOTP step is still unused, so one `nextTotp` entry works; later entries use recovery codes.
 */
async function createAdmin(
  role: PlatformRole | null = PlatformRole.PLATFORM_ADMIN,
): Promise<Admin> {
  const email = `admin-mode-${crypto.randomUUID()}@example.com`;
  const registration = await post('/api/auth/register', {
    name: 'Grace',
    email,
    password,
    confirmPassword: password,
  });
  expect(registration.status).toBe(201);
  const { id } = (await registration.json()) as { id: string };
  await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const login = await post('/api/auth/login', { email, password });
  expect(login.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  expect((await post('/api/auth/reauth', { password }, accessToken)).status).toBe(200);

  const setup = TwoFactorSetupStartResponseSchema.parse(
    await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
  );
  const confirm = await post(
    '/api/auth/two-factor/confirm',
    { code: totpAt(setup.secret, step()) },
    accessToken,
  );
  expect(confirm.status).toBe(200);
  const { recoveryCodes } = TwoFactorSetupConfirmResponseSchema.parse(await confirm.json());
  await stand.prisma.user.update({ where: { id }, data: { platformRole: role } });
  return { id, accessToken, secret: setup.secret, recoveryCodes };
}

/** The TOTP of the next step: inside the ±1 window and newer than the one setup spent. */
function nextTotp(admin: Admin): string {
  return totpAt(admin.secret, step() + 1);
}

function enter(admin: Admin, code: string): Promise<Response> {
  return post('/api/admin/mode', { code }, admin.accessToken);
}

function journal(admin: Admin, query = ''): Promise<Response> {
  return api(`/api/admin/audit${query}`, {}, admin.accessToken);
}

function sessionIdOf(accessToken: string): string {
  const payload = accessToken.split('.')[1] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sid: string }).sid;
}

function auditRows(action: string) {
  return stand.prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });
}

describe('Admin Mode (ADR-0007 §4)', () => {
  it('refuses platform routes until the admin re-enters the code, then serves them for an hour', async () => {
    const admin = await createAdmin();

    const before = await journal(admin);
    expect(before.status).toBe(403);
    await expect(before.json()).resolves.toMatchObject({ code: 'platform.admin_mode_required' });
    expect(
      AdminModeResponseSchema.parse(
        await (await api('/api/admin/mode', {}, admin.accessToken)).json(),
      ),
    ).toEqual({ active: false, expiresAt: null });

    const started = Date.now();
    const entered = await enter(admin, nextTotp(admin));
    expect(entered.status).toBe(200);
    const mode = AdminModeResponseSchema.parse(await entered.json());
    expect(mode.active).toBe(true);
    const expiresAt = new Date(mode.expiresAt!).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(started + HOUR_MS - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + HOUR_MS + 1000);
    const session = await stand.prisma.session.findUniqueOrThrow({
      where: { id: sessionIdOf(admin.accessToken) },
    });
    expect(session.adminModeUntil?.getTime()).toBe(expiresAt);

    expect((await journal(admin)).status).toBe(200);
    expect(
      AdminModeResponseSchema.parse(
        await (await api('/api/admin/mode', {}, admin.accessToken)).json(),
      ),
    ).toEqual(mode);

    // The entry is journaled with the session, the deadline and the request, never the code.
    const [record] = await auditRows('admin_mode.enter');
    expect(record).toMatchObject({
      actorKind: 'USER',
      actorUserId: admin.id,
      sessionId: session.id,
      targetType: 'session',
      targetId: session.id,
      after: { adminModeUntil: mode.expiresAt },
    });
    expect(record!.ip).not.toBeNull();
    expect(JSON.stringify(record)).not.toContain(nextTotp(admin));
  });

  it('goes out on its own when the hour is over', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    expect((await journal(admin)).status).toBe(200);

    // The hour passes: the deadline is now behind the clock.
    await stand.prisma.session.update({
      where: { id: sessionIdOf(admin.accessToken) },
      data: { adminModeUntil: new Date(Date.now() - 1) },
    });

    const expired = await journal(admin);
    expect(expired.status).toBe(403);
    await expect(expired.json()).resolves.toMatchObject({ code: 'platform.admin_mode_required' });
    expect(
      AdminModeResponseSchema.parse(
        await (await api('/api/admin/mode', {}, admin.accessToken)).json(),
      ),
    ).toEqual({ active: false, expiresAt: null });
    // A recovery code opens it again, for a fresh hour.
    expect((await enter(admin, admin.recoveryCodes[0]!)).status).toBe(200);
    expect((await journal(admin)).status).toBe(200);
  });

  it('opens with a recovery code, and that code is spent', async () => {
    const admin = await createAdmin();
    const code = admin.recoveryCodes[1]!;

    expect((await enter(admin, code)).status).toBe(200);
    await api('/api/admin/mode', { method: 'DELETE' }, admin.accessToken);

    const reused = await enter(admin, code);
    expect(reused.status).toBe(403);
    await expect(reused.json()).resolves.toMatchObject({ code: 'auth.two_factor_invalid' });
  });

  it('journals a wrong code and keeps the mode closed', async () => {
    const admin = await createAdmin();

    const wrong = await enter(admin, wrongTotp(admin.secret));

    expect(wrong.status).toBe(403);
    await expect(wrong.json()).resolves.toMatchObject({ code: 'auth.two_factor_invalid' });
    expect((await journal(admin)).status).toBe(403);
    const failures = await auditRows('admin_mode.enter_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      actorUserId: admin.id,
      sessionId: sessionIdOf(admin.accessToken),
    });
    await expect(auditRows('admin_mode.enter')).resolves.toHaveLength(0);
  });

  it('spends the step-up attempt budget and answers 429 with Retry-After', async () => {
    const admin = await createAdmin();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await enter(admin, wrongTotp(admin.secret))).status).toBe(403);
    }

    const limited = await enter(admin, nextTotp(admin));

    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    await expect(limited.json()).resolves.toMatchObject({
      code: 'auth.too_many_two_factor_attempts',
    });
  });

  it('leaves on request, journals the exit once and refuses platform routes again', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);

    const left = await api('/api/admin/mode', { method: 'DELETE' }, admin.accessToken);
    expect(left.status).toBe(200);
    expect(AdminModeResponseSchema.parse(await left.json())).toEqual({
      active: false,
      expiresAt: null,
    });
    const again = await api('/api/admin/mode', { method: 'DELETE' }, admin.accessToken);
    expect(again.status).toBe(200);

    const refused = await journal(admin);
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ code: 'platform.admin_mode_required' });
    const exits = await auditRows('admin_mode.exit');
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({
      actorUserId: admin.id,
      sessionId: sessionIdOf(admin.accessToken),
      after: { adminModeUntil: null },
    });
  });

  it('ends with the session: a revoked session keeps no Admin Mode', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    const sessionId = sessionIdOf(admin.accessToken);

    // Revoked from another device of the same account ("Devices" settings).
    const other = await authorization(stand.apps[0]!, admin.id);
    const revoked = await fetch(`${await stand.apps[0]!.getUrl()}/api/auth/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { authorization: other },
    });
    expect(revoked.status).toBe(200);

    expect((await journal(admin)).status).toBe(401);
  });

  it('asks a role holder without 2FA to turn it on, and hides the mode from everyone else', async () => {
    const withoutTwoFactor = await stand.prisma.user.create({
      data: {
        name: 'NoTotp',
        email: `no-totp-${crypto.randomUUID()}@users.invalid`,
        passwordHash: '!',
        emailVerifiedAt: new Date(),
        platformRole: PlatformRole.PLATFORM_ADMIN,
      },
    });
    const noTotpAuth = await authorization(stand.apps[0]!, withoutTwoFactor.id);
    const refused = await fetch(`${await stand.apps[0]!.getUrl()}/api/admin/mode`, {
      method: 'POST',
      headers: { authorization: noTotpAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ code: '123456' }),
    });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ code: 'platform.two_factor_required' });

    const ordinary = await createAdmin(null);
    const hidden = await enter(ordinary, nextTotp(ordinary));
    expect(hidden.status).toBe(404);
    // Reading and leaving the mode ask the same.
    for (const method of ['GET', 'DELETE']) {
      const url = `${await stand.apps[0]!.getUrl()}/api/admin/mode`;
      const unprotected = await fetch(url, { method, headers: { authorization: noTotpAuth } });
      expect([method, unprotected.status]).toEqual([method, 403]);
      expect((await api('/api/admin/mode', { method }, ordinary.accessToken)).status).toBe(404);
      expect((await api('/api/admin/mode', { method })).status).toBe(401);
    }
    // Nothing spent, nothing journaled for a caller who must not learn the route exists (the
    // rows of its own 2FA setup, `auth.reauth` and `two_factor.enable`, are older).
    expect(
      await stand.prisma.auditLog.count({ where: { action: { startsWith: 'admin_mode' } } }),
    ).toBe(0);
  });
});

describe('2FA stays on while the account is a platform admin (ADR-0007 §4)', () => {
  it('refuses to disable 2FA in the settings, before any factor is spent', async () => {
    const admin = await createAdmin();

    const refused = await post(
      '/api/auth/two-factor/disable',
      { password, code: admin.recoveryCodes[0]! },
      admin.accessToken,
    );

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ code: 'platform.two_factor_locked' });
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(user.totpEnabledAt).not.toBeNull();
    await expect(
      stand.prisma.twoFactorBackupCode.count({ where: { userId: admin.id, usedAt: null } }),
    ).resolves.toBe(10);
  });

  it('refuses under the row lock too, when the role arrives after the first check', async () => {
    const admin = await createAdmin(null);
    const { totpGeneration } = await stand.prisma.user.findUniqueOrThrow({
      where: { id: admin.id },
    });
    await stand.prisma.user.update({
      where: { id: admin.id },
      data: { platformRole: PlatformRole.PLATFORM_ADMIN },
    });

    await expect(
      stand.apps[0]!.get(TwoFactorRepository).disable(admin.id, totpGeneration),
    ).resolves.toBe('platform_admin');
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(user.totpEnabledAt).not.toBeNull();
  });

  it('still lets an ordinary account disable 2FA', async () => {
    const user = await createAdmin(null);

    const disabled = await post(
      '/api/auth/two-factor/disable',
      { password, code: user.recoveryCodes[0]! },
      user.accessToken,
    );

    expect(disabled.status).toBe(200);
  });
});

describe('GET /api/admin/audit (UL-542)', () => {
  it('is hidden from an ordinary user', async () => {
    const user = await createAdmin(null);
    expect((await journal(user)).status).toBe(404);
  });

  it('filters by actor, actor kind, action and period, and pages newest first', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    const other = '0193b6f0-0000-7000-8000-0000000000ab';
    const day = (iso: string) => new Date(`${iso}T12:00:00Z`);
    // Insert-only seed rows (the journal's trigger refuses only UPDATE and DELETE).
    await stand.prisma.auditLog.createMany({
      data: [
        {
          actorKind: 'USER',
          actorUserId: other,
          action: 'settings.update',
          createdAt: day('2026-11-01'),
        },
        {
          actorKind: 'CLI',
          action: 'platform_role.grant',
          createdAt: day('2026-11-02'),
          meta: { host: 'h', osUser: 'u' },
        },
        { actorKind: 'SYSTEM', action: 'settings.update', createdAt: day('2026-11-03') },
        {
          actorKind: 'USER',
          actorUserId: other,
          action: 'adminxmode.enter',
          createdAt: day('2026-11-04'),
        },
        {
          actorKind: 'USER',
          actorUserId: other,
          action: 'settings.reset',
          createdAt: day('2026-11-05'),
        },
      ],
    });

    const read = async (query: string) => {
      const response = await journal(admin, query);
      expect(response.status).toBe(200);
      return AuditLogPageResponseSchema.parse(await response.json());
    };

    const byOther = await read(`?actor=${other}`);
    expect(byOther.entries.map((entry) => entry.action)).toEqual([
      'settings.reset',
      'adminxmode.enter',
      'settings.update',
    ]);
    expect((await read('?actorKind=CLI')).entries.map((entry) => entry.action)).toEqual([
      'platform_role.grant',
    ]);
    expect((await read('?action=settings.update')).entries).toHaveLength(2);
    // A prefix matches its own namespace only: `_` is not a wildcard here.
    expect((await read('?action=admin_mode.*')).entries.map((entry) => entry.action)).toEqual([
      'admin_mode.enter',
    ]);
    expect((await read('?action=settings.*')).entries).toHaveLength(3);
    const period = await read('?from=2026-11-02T00:00:00Z&to=2026-11-04T00:00:00Z');
    expect(period.entries.map((entry) => entry.action)).toEqual([
      'settings.update',
      'platform_role.grant',
    ]);

    // Eight rows in all (five seeded, the `auth.reauth` and `two_factor.enable` of the admin's
    // 2FA setup, and the admin's own entry), two per page.
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await read(`?limit=2${cursor ? `&before=${cursor}` : ''}`);
      seen.push(...page.entries.map((entry) => entry.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(4);
    expect(new Set(seen).size).toBe(8);
    expect([...seen].sort().reverse()).toEqual(seen);
  });

  it('filters by target type and target id, and ignores a target id alone', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    await stand.prisma.auditLog.createMany({
      data: [
        {
          actorKind: 'USER',
          actorUserId: admin.id,
          action: 'settings.update',
          targetType: 'setting',
          targetId: 'files.max_size_mb',
        },
        {
          actorKind: 'USER',
          actorUserId: admin.id,
          action: 'settings.update',
          targetType: 'setting',
          targetId: 'features.flags',
        },
        {
          actorKind: 'USER',
          actorUserId: admin.id,
          action: 'user.rename',
          targetType: 'user',
          targetId: '0193b6f0-0000-7000-8000-0000000000ab',
        },
        { actorKind: 'SYSTEM', action: 'system.sweep' },
      ],
    });

    const read = async (query: string) => {
      const response = await journal(admin, query);
      expect(response.status).toBe(200);
      return AuditLogPageResponseSchema.parse(await response.json());
    };

    expect((await read('?targetType=setting')).entries.map((entry) => entry.targetId)).toEqual([
      'features.flags',
      'files.max_size_mb',
    ]);
    expect((await read('?targetType=setting&targetId=files.max_size_mb')).entries).toHaveLength(1);
    // createAdmin's 2FA confirmation journals its own `two_factor.enable` about the user.
    expect((await read('?targetType=user')).entries.map((entry) => entry.action).sort()).toEqual([
      'two_factor.enable',
      'user.rename',
    ]);
    // A bare targetId is not a filter: without a targetType it matches nothing extra.
    expect((await read('?targetId=files.max_size_mb')).entries).toHaveLength(
      (await read('')).entries.length,
    );
  });

  it('rejects an invalid filter with 400', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);

    for (const query of ['?limit=0', '?actor=nobody', '?from=yesterday', '?action=Drop%20table']) {
      expect((await journal(admin, query)).status).toBe(400);
    }
  });

  it('offers no way to change or delete journal rows', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    const [row] = await auditRows('admin_mode.enter');

    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      const response = await api(`/api/admin/audit/${row!.id}`, { method }, admin.accessToken);
      expect(response.status).toBe(404);
    }
    expect((await api('/api/admin/audit', { method: 'DELETE' }, admin.accessToken)).status).toBe(
      404,
    );
    await expect(auditRows('admin_mode.enter')).resolves.toHaveLength(1);
  });
});

describe('POST /api/admin/audit/export (UL-546)', () => {
  const exportJournal = (admin: Admin, body: unknown = {}): Promise<Response> =>
    post('/api/admin/audit/export', body, admin.accessToken);

  it('is hidden from an ordinary user and closed without the mode', async () => {
    const user = await createAdmin(null);
    expect((await exportJournal(user)).status).toBe(404);

    const admin = await createAdmin();
    const closed = await exportJournal(admin);
    expect(closed.status).toBe(403);
    await expect(closed.json()).resolves.toMatchObject({
      code: 'platform.admin_mode_required',
    });
  });

  it('answers the filtered journal as CSV and journals the export itself', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    await stand.prisma.auditLog.createMany({
      data: [
        {
          actorKind: 'USER',
          actorUserId: admin.id,
          action: 'settings.update',
          targetType: 'setting',
          targetId: 'files.max_size_mb',
          before: { overridden: true, value: 50 },
          after: { overridden: true, value: 100 },
          reason: 'ticket 7',
        },
        {
          actorKind: 'CLI',
          action: 'platform_role.grant',
          meta: { host: 'h', osUser: 'u' },
        },
      ],
    });

    const response = await exportJournal(admin, { action: 'settings.*' });
    expect(response.status).toBe(200);
    const { csv, filename } = AuditLogExportResponseSchema.parse(await response.json());
    expect(filename).toMatch(/^audit-\d{4}-\d{2}-\d{2}\.csv$/);

    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      '"id","created_at","actor_kind","actor_user_id","subject_user_id","impersonation_id","session_id","action","target_type","target_id","reason","request_id","ip","user_agent","before","after","meta"',
    );
    // The filter keeps the settings row only: no admin_mode.enter, no platform_role.grant.
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"settings.update"');
    expect(lines[1]).toContain('"files.max_size_mb"');
    expect(csv).not.toContain('admin_mode.enter');
    expect(csv).not.toContain('platform_role.grant');

    // The export is itself journaled (ADR-0007 §6), with the filters and the row count.
    const [record] = await auditRows('audit.export');
    expect(record).toMatchObject({
      actorKind: 'USER',
      actorUserId: admin.id,
      action: 'audit.export',
      meta: { filters: { action: 'settings.*' }, count: 1 },
    });

    // A bare targetId filters nothing, so the record does not claim it did.
    expect((await exportJournal(admin, { targetId: 'files.max_size_mb' })).status).toBe(200);
    const bare = (await auditRows('audit.export')).find(
      (row) => (row.meta as { filters: Record<string, string> }).filters.action === undefined,
    );
    expect((bare?.meta as { filters: Record<string, string> } | undefined)?.filters).toEqual({});
  });

  it('exports every matching row without filters, escaping commas and quotes', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    await stand.prisma.auditLog.create({
      data: {
        actorKind: 'USER',
        actorUserId: admin.id,
        action: 'settings.update',
        reason: 'comma, and "quotes"',
      },
    });

    const response = await exportJournal(admin);
    expect(response.status).toBe(200);
    const { csv } = AuditLogExportResponseSchema.parse(await response.json());
    // Both seeded rows and the admin's own admin_mode.enter, newest first.
    expect(csv).toContain('"comma, and ""quotes"""');
    expect(csv).toContain('admin_mode.enter');
  });

  it('defuses spreadsheet formulas in free-text cells', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);
    await stand.prisma.auditLog.create({
      data: {
        actorKind: 'USER',
        actorUserId: admin.id,
        action: 'settings.update',
        reason: '=HYPERLINK("http://example.test","x")',
      },
    });

    const response = await exportJournal(admin, { action: 'settings.*' });
    expect(response.status).toBe(200);
    const { csv } = AuditLogExportResponseSchema.parse(await response.json());
    expect(csv).toContain(`"'=HYPERLINK(""http://example.test"",""x"")"`);
  });

  it('rejects invalid filters with 400', async () => {
    const admin = await createAdmin();
    expect((await enter(admin, nextTotp(admin))).status).toBe(200);

    for (const body of [
      { actor: 'nobody' },
      { action: 'Drop table' },
      { targetType: 'Settings' },
      { from: '2026-12-10T00:00:00Z', to: '2026-12-01T00:00:00Z' },
    ]) {
      expect((await exportJournal(admin, body)).status).toBe(400);
    }
  });
});
