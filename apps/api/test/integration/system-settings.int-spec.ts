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

    const response = await put(auth, 'messages.max_length', { value: 4000 });
    expect(response.status).toBe(200);
    expect(publish).toHaveBeenCalled();

    await expect
      .poll(() => second.get(SettingsService).get('messages.max_length'), {
        timeout: SNAPSHOT_TTL_MS + 2_000,
        interval: 100,
      })
      .toBe(4000);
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
    const key = 'maintenance.banner';
    const auth = await admin();
    expect((await put(auth, key, { value: 'Upgrade at 22:00' })).status).toBe(200);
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
    expect(await listed(stand.apps[0]!, auth, key)).toMatchObject({ value: 'Upgrade at 22:00' });
  });
});

describe('journal and rollback', () => {
  it('journals before and after with the reason, and restores the value before a record', async () => {
    const auth = await admin();
    expect((await put(auth, 'maintenance.banner', { value: 'Upgrade at 22:00' })).status).toBe(200);
    expect((await put(auth, 'maintenance.banner', { value: 'Upgrade at 23:00' })).status).toBe(200);

    const records = await stand.prisma.auditLog.findMany({
      where: { action: 'settings.update', targetId: 'maintenance.banner' },
      orderBy: { id: 'asc' },
    });
    expect(records.map(({ before, after }) => ({ before, after }))).toEqual([
      { before: { overridden: false }, after: { overridden: true, value: 'Upgrade at 22:00' } },
      {
        before: { overridden: true, value: 'Upgrade at 22:00' },
        after: { overridden: true, value: 'Upgrade at 23:00' },
      },
    ]);
    expect(records[0]).toMatchObject({ targetType: 'setting', actorKind: 'USER' });

    const restored = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: records[0]!.id,
    });
    expect(restored.status).toBe(200);
    expect(SystemSettingSchema.parse(await restored.json())).toMatchObject({
      value: null,
      source: 'default',
    });
    expect(await stand.prisma.systemSetting.count({ where: { key: 'maintenance.banner' } })).toBe(
      0,
    );
    const restore = await stand.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.restore' },
    });
    expect(restore.meta).toMatchObject({ fromAuditId: records[0]!.id });
  });

  it('journals a settings flag named like a secret as it is, so it can be restored', async () => {
    const auth = await admin();
    const methods = { password: false, emailLink: true, github: true };
    expect((await put(auth, 'access.login_methods', { value: methods })).status).toBe(200);
    const record = await stand.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.update', targetId: 'access.login_methods' },
    });
    expect(record.after).toEqual({ overridden: true, value: methods });
    expect(
      (await put(auth, 'access.login_methods', { value: { ...methods, password: true } })).status,
    ).toBe(200);
    const restored = await call(stand.apps[0]!, 'POST', '/admin/settings/restore', auth, {
      auditId: (
        await stand.prisma.auditLog.findFirstOrThrow({
          where: { action: 'settings.update', targetId: 'access.login_methods' },
          orderBy: { id: 'desc' },
        })
      ).id,
    });
    expect(restored.status).toBe(200);
    expect(SystemSettingSchema.parse(await restored.json()).value).toEqual(methods);
  });

  it('rolls the change back when the audit record cannot be written (fail-closed)', async () => {
    const auth = await admin();
    vi.spyOn(stand.apps[0]!.get(AuditService), 'record').mockRejectedValueOnce(
      new Error('audit unavailable'),
    );
    const failed = await put(auth, 'messages.max_length', { value: 4000 });
    expect(failed.status).toBe(500);
    expect(await stand.prisma.systemSetting.count()).toBe(0);
    expect(stand.apps[0]!.get(SettingsService).get('messages.max_length')).toBe(40_000);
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
