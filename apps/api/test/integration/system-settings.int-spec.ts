// System settings on real apps, database and Redis (UL-545, ADR-0007 §5): a change made through
// one api reaches another api and the worker over `settings:changed` in under 2 s, and by the
// snapshot TTL when the message is lost; env locks a key; ENV keys never change from the admin;
// every change is journaled with before/after in its own transaction (fail-closed); a change can
// be rolled back; maintenance mode answers 503 to writes and pauses the queues.
import { Test, type TestingModule } from '@nestjs/testing';
import { SystemSettingSchema, SystemSettingsResponseSchema } from '@app/contracts';
import type { INestApplication } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/core/audit/audit.service.js';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { SettingsBus, SETTINGS_CHANNEL } from '../../src/core/settings/settings.bus.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { QueueDebugProcessor } from '../../src/modules/queue-debug/queue-debug.processor.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkerModule } from '../../src/worker.module.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const workers: TestingModule[] = [];
/** SETTINGS_SNAPSHOT_MAX_AGE_SECONDS of vitest.integration.config.ts. */
const SNAPSHOT_TTL_MS = 5_000;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const worker of workers.splice(0)) await worker.close();
  delete process.env.SETTING_ACCESS__INVITE_TTL_HOURS;
});

// Registered after useStand, so it runs after the stand's resetData has emptied system_settings:
// every process drops what the previous test stored before this test starts.
beforeEach(async () => {
  await reloadAll();
});

async function reloadAll(): Promise<void> {
  await Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));
}

async function startWorker(): Promise<TestingModule> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue('test-worker-1')
    .compile();
  workers.push(moduleRef);
  await moduleRef.init();
  return moduleRef;
}

/** A platform admin with 2FA, signed in on `app`, in Admin Mode (UL-544). */
async function admin(app: INestApplication = stand.apps[0]!): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      name: 'settings-admin',
      email: `settings-admin-${crypto.randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      totpEnabledAt: new Date(),
      platformRole: PlatformRole.PLATFORM_ADMIN,
    },
    select: { id: true },
  });
  const header = await authorization(app, user.id);
  await openAdminMode(stand.prisma, header);
  return header;
}

async function call(
  app: INestApplication,
  method: string,
  path: string,
  auth: string | null,
  body?: unknown,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function put(auth: string, key: string, body: unknown, app = stand.apps[0]!) {
  return call(app, 'PUT', `/admin/settings/${key}`, auth, body);
}

async function listed(app: INestApplication, auth: string, key: string) {
  const response = await call(app, 'GET', '/admin/settings', auth);
  expect(response.status).toBe(200);
  const { settings } = SystemSettingsResponseSchema.parse(await response.json());
  const setting = settings.find((entry) => entry.key === key);
  if (!setting) throw new Error(`${key} is not listed`);
  return setting;
}

describe('system settings across processes', () => {
  it(
    'reaches the other api and the worker over settings:changed in under 2 s',
    async () => {
      const [first, second] = stand.apps as [INestApplication, INestApplication];
      const worker = await startWorker();
      const auth = await admin(first);
      const messages: string[] = [];
      const subscriber = stand.redis.duplicate();
      await subscriber.connect();
      await subscriber.subscribe(SETTINGS_CHANNEL, (message) => messages.push(message));

      try {
        const started = Date.now();
        const response = await put(auth, 'access.invite_ttl_hours', { value: 48 });
        expect(response.status).toBe(200);
        expect(SystemSettingSchema.parse(await response.json())).toMatchObject({
          key: 'access.invite_ttl_hours',
          value: 48,
          source: 'db',
          version: 1,
        });
        // The writing process sees its own change before it answers.
        expect(first.get(SettingsService).get('access.invite_ttl_hours')).toBe(48);

        await expect
          .poll(() => second.get(SettingsService).get('access.invite_ttl_hours'), {
            timeout: 2_000,
            interval: 20,
          })
          .toBe(48);
        await expect
          .poll(() => worker.get(SettingsService).get('access.invite_ttl_hours'), {
            timeout: 2_000,
            interval: 20,
          })
          .toBe(48);
        expect(Date.now() - started).toBeLessThan(2_000 + 500);
        await expect.poll(() => messages.length, WAIT).toBeGreaterThan(0);
        expect(JSON.parse(messages[0]!)).toEqual({ key: 'access.invite_ttl_hours', version: 1 });
      } finally {
        await subscriber.quit();
      }
    },
    caseTimeout(2),
  );

  it('catches up by the snapshot TTL when the message is lost', async () => {
    const [first, second] = stand.apps as [INestApplication, INestApplication];
    const auth = await admin(first);
    const publish = vi.spyOn(first.get(SettingsBus), 'publish').mockResolvedValue();

    const response = await put(auth, 'session.refresh_ttl_days', { value: 30 });
    expect(response.status).toBe(200);
    expect(publish).toHaveBeenCalled();

    await expect
      .poll(() => second.get(SettingsService).get('session.refresh_ttl_days'), {
        timeout: SNAPSHOT_TTL_MS + 2_000,
        interval: 100,
      })
      .toBe(30);
  });

  it('serves the database value to a service: a new invite link lives as long as the setting says', async () => {
    const auth = await admin();
    expect((await put(auth, 'access.invite_ttl_hours', { value: 2 })).status).toBe(200);
    // A platform admin holds no workspace roles (ADR-0007 §1.2): an ordinary user invites.
    const member = await authorization(stand.apps[0]!, DEFAULT_AUTHOR_ID);
    const workspace = await call(stand.apps[0]!, 'POST', '/workspaces', member, {
      name: 'Settings',
      slug: `settings-${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(workspace.status).toBe(201);
    const { slug } = (await workspace.json()) as { slug: string };
    const started = Date.now();
    const invite = await call(stand.apps[0]!, 'POST', `/workspaces/${slug}/invites`, member, {
      role: 'MEMBER',
    });
    expect(invite.status).toBe(201);
    const row = await stand.prisma.invite.findFirstOrThrow({
      where: { createdById: DEFAULT_AUTHOR_ID },
    });
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(started + 2 * 60 * 60 * 1000 - 1000);
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 2 * 60 * 60 * 1000 + 1000);
  });
});

describe('what the admin cannot change', () => {
  it('answers 409 settings.locked_by_env for a key env sets, and lists it as locked', async () => {
    const auth = await admin();
    process.env.SETTING_ACCESS__INVITE_TTL_HOURS = '12';
    await reloadAll();

    const setting = await listed(stand.apps[0]!, auth, 'access.invite_ttl_hours');
    expect(setting).toMatchObject({ value: 12, source: 'env', lockedByEnv: true, readOnly: true });
    const refused = await put(auth, 'access.invite_ttl_hours', { value: 48 });
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ code: 'settings.locked_by_env' });
    expect(await stand.prisma.systemSetting.count()).toBe(0);
  });

  it.each([
    'retention.audit_log_days',
    'security.admin_mode_ttl_minutes',
    'security.admin_ip_allowlist',
    'security.impersonation_allowed',
  ])('answers 409 settings.env_only for %s', async (key) => {
    const auth = await admin();
    const refused = await put(auth, key, { value: 1, reason: 'try to weaken it' });
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ code: 'settings.env_only' });
    expect(await stand.prisma.auditLog.count({ where: { action: 'settings.update' } })).toBe(0);
  });

  it('never sends a secret, only whether it is set', async () => {
    const auth = await admin();
    const secret = await listed(stand.apps[0]!, auth, 'security.jwt_access_secret');
    expect(secret).toMatchObject({ secret: true, isSet: true, value: null, readOnly: true });
  });

  it.each([
    ['access.user_cap', 50],
    ['access.login_methods', { password: true, emailLink: true, github: false }],
    ['messages.max_length', 4000],
    ['maintenance.banner', 'Upgrade at 22:00'],
    ['files.max_size_mb', 10],
    ['retention.message_days', 90],
  ])(
    'answers 409 settings.not_applied for %s, which nothing reads yet (UL-919)',
    async (key, value) => {
      const auth = await admin();
      const refused = await put(auth, key, { value, reason: 'try to preconfigure it' });
      expect(refused.status).toBe(409);
      await expect(refused.json()).resolves.toMatchObject({ code: 'settings.not_applied' });
      expect(await stand.prisma.systemSetting.count()).toBe(0);
      expect(await stand.prisma.auditLog.count({ where: { action: 'settings.update' } })).toBe(0);
    },
  );

  it('answers 409 settings.not_applied on the restore of an override written before the mark', async () => {
    const auth = await admin();
    // Before UL-919 the key could be written; its journal rows stay restorable-looking forever.
    const legacy = await stand.prisma.auditLog.create({
      data: {
        actorKind: 'USER',
        actorUserId: DEFAULT_AUTHOR_ID,
        action: 'settings.update',
        targetType: 'setting',
        targetId: 'access.login_methods',
        before: { overridden: true, value: { password: false, emailLink: true, github: true } },
        after: { overridden: false },
      },
      select: { id: true },
    });
    const refused = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: legacy.id,
    });
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ code: 'settings.not_applied' });
    expect(await stand.prisma.systemSetting.count()).toBe(0);
    expect(await stand.prisma.auditLog.count({ where: { action: 'settings.restore' } })).toBe(0);
  });

  it('removes an override written before the mark when its first change is restored', async () => {
    const auth = await admin();
    const key = 'access.user_cap';
    await stand.prisma.systemSetting.create({ data: { key, value: 50 } });
    const first = await stand.prisma.auditLog.create({
      data: {
        actorKind: 'USER',
        actorUserId: DEFAULT_AUTHOR_ID,
        action: 'settings.update',
        targetType: 'setting',
        targetId: key,
        before: { overridden: false },
        after: { overridden: true, value: 50 },
      },
      select: { id: true },
    });
    await reloadAll();
    expect(await listed(stand.apps[0]!, auth, key)).toMatchObject({
      value: 50,
      source: 'db',
      notApplied: true,
    });

    const restored = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: first.id,
    });
    expect(restored.status).toBe(200);
    expect(SystemSettingSchema.parse(await restored.json())).toMatchObject({
      value: null,
      source: 'default',
    });
    expect(await stand.prisma.systemSetting.count({ where: { key } })).toBe(0);
    const records = await stand.prisma.auditLog.findMany({
      where: { action: 'settings.restore', targetId: key },
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      before: { overridden: true, value: 50 },
      after: { overridden: false },
      meta: { fromAuditId: first.id },
    });
  });

  it('lists the notApplied mark on the keys nothing reads, and not on the read ones', async () => {
    const auth = await admin();
    const response = await call(stand.apps[0]!, 'GET', '/admin/settings', auth);
    expect(response.status).toBe(200);
    const { settings } = SystemSettingsResponseSchema.parse(await response.json());
    const byKey = new Map(settings.map((setting) => [setting.key, setting.notApplied]));
    for (const key of [
      'access.user_cap',
      'access.login_methods',
      'files.max_size_mb',
      'messages.max_length',
      'maintenance.banner',
      'retention.message_days',
      'security.enforce_two_factor',
      'security.admin_ip_allowlist',
      'retention.audit_log_days',
    ]) {
      expect(byKey.get(key), key).toBe(true);
    }
    for (const key of [
      'access.registration_mode',
      'access.email_domain_allowlist',
      'access.email_domain_denylist',
      'access.invite_ttl_hours',
      'maintenance.enabled',
      'security.password_min_length',
      'security.admin_mode_ttl_minutes',
      'product.name',
    ]) {
      expect(byKey.get(key), key).toBe(false);
    }
    expect(settings.every((setting) => typeof setting.notApplied === 'boolean')).toBe(true);
  });

  // vitest.integration.config.ts turns IMPERSONATION_ENABLED on for the UL-550 spec, so here the
  // setting can switch it off and back on. That it never turns on what env keeps off is the
  // registry's check, covered by settings.registry.spec.ts.
  it('switches impersonation off and back on within what IMPERSONATION_ENABLED allows', async () => {
    const auth = await admin();
    const off = await put(auth, 'impersonation.enabled', { value: false, reason: 'incident' });
    expect(off.status).toBe(200);
    await expect(off.json()).resolves.toMatchObject({ value: false });
    const on = await put(auth, 'impersonation.enabled', { value: true, reason: 'resolved' });
    expect(on.status).toBe(200);
    await expect(on.json()).resolves.toMatchObject({ value: true });
  });

  it('asks for a reason on a destructive switch and refuses invalid values', async () => {
    const auth = await admin();
    const noReason = await put(auth, 'maintenance.enabled', { value: true });
    expect(noReason.status).toBe(400);
    await expect(noReason.json()).resolves.toMatchObject({ code: 'settings.reason_required' });
    const invalid = await put(auth, 'security.password_min_length', { value: 8 });
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({ code: 'settings.invalid_value' });
    const unknown = await put(auth, 'nothing.here', { value: 1 });
    expect(unknown.status).toBe(404);
  });

  it('keeps the settings behind the platform rule and Admin Mode', async () => {
    const user = await stand.prisma.user.create({
      data: {
        name: 'not-admin',
        email: `not-admin-${crypto.randomUUID()}@users.invalid`,
        passwordHash: '!',
        emailVerifiedAt: new Date(),
        totpEnabledAt: new Date(),
      },
      select: { id: true },
    });
    const header = await authorization(stand.apps[0]!, user.id);
    const key = 'product.name';
    const auth = await admin();
    expect((await put(auth, key, { value: 'Upgrade Herald' })).status).toBe(200);
    const record = await stand.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.update', targetId: key },
    });
    for (const [method, path, body] of [
      ['GET', '/admin/settings', undefined],
      ['PUT', `/admin/settings/${key}`, { value: 'theirs' }],
      ['POST', '/admin/settings/restore', { auditId: record.id }],
    ] as const) {
      const refused = await call(stand.apps[0]!, method, path, header, body);
      expect([method, refused.status]).toEqual([method, 404]);
      const guest = await call(stand.apps[0]!, method, path, null, body);
      expect([method, guest.status]).toEqual([method, 401]);
    }
    expect(await listed(stand.apps[0]!, auth, key)).toMatchObject({ value: 'Upgrade Herald' });
  });
});

describe('journal and rollback', () => {
  it('journals before and after with the reason, and restores the value before a record', async () => {
    const auth = await admin();
    expect((await put(auth, 'access.invite_ttl_hours', { value: 48 })).status).toBe(200);
    expect((await put(auth, 'access.invite_ttl_hours', { value: 72 })).status).toBe(200);

    const records = await stand.prisma.auditLog.findMany({
      where: { action: 'settings.update', targetId: 'access.invite_ttl_hours' },
      orderBy: { id: 'asc' },
    });
    expect(records.map(({ before, after }) => ({ before, after }))).toEqual([
      { before: { overridden: false }, after: { overridden: true, value: 48 } },
      {
        before: { overridden: true, value: 48 },
        after: { overridden: true, value: 72 },
      },
    ]);
    expect(records[0]).toMatchObject({ targetType: 'setting', actorKind: 'USER' });

    const restored = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: records[0]!.id,
    });
    expect(restored.status).toBe(200);
    expect(SystemSettingSchema.parse(await restored.json())).toMatchObject({
      value: 24,
      source: 'default',
    });
    expect(
      await stand.prisma.systemSetting.count({ where: { key: 'access.invite_ttl_hours' } }),
    ).toBe(0);
    const restore = await stand.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.restore' },
    });
    expect(restore.meta).toMatchObject({ fromAuditId: records[0]!.id });
  });

  it('journals an object value as it is, so it can be restored', async () => {
    const auth = await admin();
    const limits = { rpm: 30, rpd: 2000, backgroundShare: 0.5 };
    expect((await put(auth, 'ai.shared_limits', { value: limits })).status).toBe(200);
    const record = await stand.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.update', targetId: 'ai.shared_limits' },
    });
    expect(record.after).toEqual({ overridden: true, value: limits });
    expect((await put(auth, 'ai.shared_limits', { value: { ...limits, rpm: 40 } })).status).toBe(
      200,
    );
    const restored = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: (
        await stand.prisma.auditLog.findFirstOrThrow({
          where: { action: 'settings.update', targetId: 'ai.shared_limits' },
          orderBy: { id: 'desc' },
        })
      ).id,
    });
    expect(restored.status).toBe(200);
    expect(SystemSettingSchema.parse(await restored.json()).value).toEqual(limits);
  });

  it('rolls the change back when the audit record cannot be written (fail-closed)', async () => {
    const auth = await admin();
    vi.spyOn(stand.apps[0]!.get(AuditService), 'record').mockRejectedValueOnce(
      new Error('audit unavailable'),
    );
    const failed = await put(auth, 'security.password_breach_check', { value: false });
    expect(failed.status).toBe(500);
    expect(await stand.prisma.systemSetting.count()).toBe(0);
    expect(stand.apps[0]!.get(SettingsService).get('security.password_breach_check')).toBe(true);
  });
});

describe('maintenance mode', () => {
  it(
    'answers 503 to writes on every api and pauses the worker, and the admin switches it off',
    async () => {
      const [first, second] = stand.apps as [INestApplication, INestApplication];
      const worker = await startWorker();
      const processor = worker.get(QueueDebugProcessor);
      const auth = await admin(first);

      const on = await put(auth, 'maintenance.enabled', {
        value: true,
        reason: 'database upgrade',
      });
      expect(on.status).toBe(200);
      await expect
        .poll(() => second.get(SettingsService).get('maintenance.enabled'), WAIT)
        .toBe(true);

      const member = await authorization(second, DEFAULT_AUTHOR_ID);
      const write = await call(second, 'POST', '/workspaces', member, {
        name: 'No',
        slug: 'no-way',
      });
      expect(write.status).toBe(503);
      await expect(write.json()).resolves.toMatchObject({ code: 'service.maintenance' });
      expect((await call(second, 'GET', '/workspaces', member)).status).toBe(200);
      await expect.poll(() => processor.worker.isPaused(), WAIT).toBe(true);

      const off = await put(auth, 'maintenance.enabled', { value: false, reason: 'done' }, second);
      expect(off.status).toBe(200);
      await expect
        .poll(() => first.get(SettingsService).get('maintenance.enabled'), WAIT)
        .toBe(false);
      await expect.poll(() => processor.worker.isPaused(), WAIT).toBe(false);
    },
    caseTimeout(4),
  );
});
