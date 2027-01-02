import type { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.service.js';
import type { SettingsBus } from './settings.bus.js';
import type { SettingKey } from './settings.registry.js';
import type { SettingsRepository } from './settings.repository.js';
import type { SettingsService } from './settings.service.js';
import { settingsStub } from './settings.testing.js';
import { type SettingsActor, SettingsWriter } from './settings.writer.js';

const actor: SettingsActor = {
  userId: '019a8f00-0000-7000-8000-000000000001',
  sessionId: '019a8f00-0000-7000-8000-000000000002',
  request: { requestId: 'req-1', ip: '203.0.113.7', userAgent: 'vitest' },
};

const configValues: Record<string, unknown> = {
  FILE_MAX_SIZE_MB_CEILING: 100,
  IMPERSONATION_ENABLED: false,
};

function setup(options: { locked?: SettingKey[]; current?: unknown; audit?: unknown } = {}) {
  const tx = { marker: 'tx' };
  const order: string[] = [];
  const stub = settingsStub();
  const settings = {
    get: (key: SettingKey) => stub.get(key),
    onChange: () => () => undefined,
    describe: (key: SettingKey) => ({
      ...stub.describe(key),
      lockedByEnv: options.locked?.includes(key) ?? false,
    }),
    reload: vi.fn(() => {
      order.push('reload');
      return Promise.resolve();
    }),
  } as unknown as SettingsService;
  const repository = {
    transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) => {
      order.push('begin');
      const result = await work(tx);
      order.push('commit');
      return result;
    }),
    lockKey: vi.fn(() => {
      order.push('lock');
      return Promise.resolve(
        options.current === undefined
          ? null
          : { value: options.current, version: 1, updatedAt: new Date(), updatedBy: null },
      );
    }),
    write: vi.fn(() => {
      order.push('write');
      return Promise.resolve(2);
    }),
    remove: vi.fn(() => {
      order.push('remove');
      return Promise.resolve();
    }),
    findAuditRecord: vi.fn(() => Promise.resolve(options.audit ?? null)),
  };
  const audit = {
    record: vi.fn(() => {
      order.push('audit');
      return Promise.resolve({ id: 'audit-1' });
    }),
  };
  const bus = {
    publish: vi.fn(() => {
      order.push('publish');
      return Promise.resolve();
    }),
  };
  const config = { get: (name: string) => configValues[name] };
  const writer = new SettingsWriter(
    repository as unknown as SettingsRepository,
    settings,
    bus as unknown as SettingsBus,
    audit as unknown as AuditService,
    config as never,
  );
  return { writer, repository, audit, bus, settings, order, tx };
}

async function rejection(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await promise;
  } catch (error) {
    const exception = error as HttpException;
    const body = exception.getResponse() as { code: string };
    return { status: exception.getStatus(), code: body.code };
  }
  throw new Error('expected a rejection');
}

describe('SettingsWriter.update', () => {
  it('writes, journals before/after in the same transaction, then reloads and publishes', async () => {
    const { writer, repository, audit, bus, order, tx } = setup({ current: 24 });
    await expect(writer.update(actor, 'access.invite_ttl_hours', 48)).resolves.toBe(
      'access.invite_ttl_hours',
    );
    expect(order).toEqual(['begin', 'lock', 'write', 'audit', 'commit', 'reload', 'publish']);
    expect(repository.write).toHaveBeenCalledWith(tx, 'access.invite_ttl_hours', 48, actor.userId);
    expect(audit.record).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: 'settings.update',
        target: { type: 'setting', id: 'access.invite_ttl_hours' },
        before: { overridden: true, value: 24 },
        after: { overridden: true, value: 48 },
        reason: null,
        // Registry values carry no secrets, so nothing in them is masked away: a field named
        // like one is journaled as it is, or it could not be restored.
        maskFieldNames: false,
      }),
    );
    expect(bus.publish).toHaveBeenCalledWith({ key: 'access.invite_ttl_hours', version: 2 });
  });

  it('journals a key without an override as not overridden', async () => {
    const { writer, audit } = setup();
    await writer.update(actor, 'product.name', 'Renamed');
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        before: { overridden: false },
        after: { overridden: true, value: 'Renamed' },
      }),
    );
  });

  it('rolls the change back when the audit record fails (fail-closed)', async () => {
    const { writer, audit, bus, order } = setup();
    audit.record.mockRejectedValueOnce(new Error('audit down'));
    await expect(writer.update(actor, 'access.invite_ttl_hours', 48)).rejects.toThrow('audit down');
    expect(order).not.toContain('commit');
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown key', async () => {
    const { writer } = setup();
    await expect(rejection(writer.update(actor, 'nope.nothing', 1))).resolves.toEqual({
      status: 404,
      code: 'settings.unknown_key',
    });
  });

  it.each([
    'retention.audit_log_days',
    'security.admin_mode_ttl_minutes',
    'security.admin_ip_allowlist',
    'security.impersonation_allowed',
    'security.jwt_access_secret',
  ])('answers 409 settings.env_only for %s', async (key) => {
    const { writer, repository } = setup();
    await expect(rejection(writer.update(actor, key, 1))).resolves.toEqual({
      status: 409,
      code: 'settings.env_only',
    });
    expect(repository.transaction).not.toHaveBeenCalled();
  });

  it('answers 409 settings.locked_by_env for a key env sets', async () => {
    const { writer } = setup({ locked: ['access.invite_ttl_hours'] });
    await expect(rejection(writer.update(actor, 'access.invite_ttl_hours', 48))).resolves.toEqual({
      status: 409,
      code: 'settings.locked_by_env',
    });
  });

  it('asks for a reason on a destructive switch', async () => {
    const { writer } = setup();
    await expect(rejection(writer.update(actor, 'maintenance.enabled', true))).resolves.toEqual({
      status: 400,
      code: 'settings.reason_required',
    });
    await expect(
      writer.update(actor, 'maintenance.enabled', true, 'database upgrade'),
    ).resolves.toBe('maintenance.enabled');
  });

  it('refuses a value outside the schema or above the env ceiling', async () => {
    const { writer } = setup();
    await expect(rejection(writer.update(actor, 'access.invite_ttl_hours', 0))).resolves.toEqual({
      status: 400,
      code: 'settings.invalid_value',
    });
    await expect(
      rejection(writer.update(actor, 'security.password_min_length', 8)),
    ).resolves.toEqual({ status: 400, code: 'settings.invalid_value' });
  });

  it.each([
    'access.registration_mode',
    'access.login_methods',
    'messages.max_length',
    'maintenance.banner',
    'retention.message_days',
  ])('answers 409 settings.not_applied for %s, which nothing reads yet', async (key) => {
    const { writer, repository, bus } = setup();
    // The refusal comes before validation and the reason check, so any value and reason do.
    await expect(rejection(writer.update(actor, key, null, 'try it'))).resolves.toEqual({
      status: 409,
      code: 'settings.not_applied',
    });
    expect(repository.transaction).not.toHaveBeenCalled();
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('refuses a not-applied key before asking for the reason a destructive one needs', async () => {
    const { writer } = setup();
    // retention.message_days is requiresReason too; the missing reader is the first answer.
    await expect(rejection(writer.update(actor, 'retention.message_days', 90))).resolves.toEqual({
      status: 409,
      code: 'settings.not_applied',
    });
  });

  it('cannot turn impersonation on when IMPERSONATION_ENABLED is off', async () => {
    const { writer } = setup();
    await expect(
      rejection(writer.update(actor, 'impersonation.enabled', true, 'support case')),
    ).resolves.toEqual({ status: 400, code: 'settings.invalid_value' });
    await expect(writer.update(actor, 'impersonation.enabled', false, 'incident')).resolves.toBe(
      'impersonation.enabled',
    );
  });
});

describe('SettingsWriter.restore', () => {
  const record = (before: unknown, overrides: Record<string, unknown> = {}) => ({
    action: 'settings.update',
    targetType: 'setting',
    targetId: 'access.invite_ttl_hours',
    before,
    ...overrides,
  });

  it('writes back the value before the record, journaled as settings.restore', async () => {
    const { writer, repository, audit } = setup({
      current: 48,
      audit: record({ overridden: true, value: 24 }),
    });
    await expect(writer.restore(actor, 'audit-0')).resolves.toBe('access.invite_ttl_hours');
    expect(repository.write).toHaveBeenCalledWith(
      expect.anything(),
      'access.invite_ttl_hours',
      24,
      actor.userId,
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'settings.restore',
        before: { overridden: true, value: 48 },
        after: { overridden: true, value: 24 },
        meta: { fromAuditId: 'audit-0' },
      }),
    );
  });

  it('removes the override when there was none before the record', async () => {
    const { writer, repository } = setup({
      current: 48,
      audit: record({ overridden: false }),
    });
    await writer.restore(actor, 'audit-0');
    expect(repository.remove).toHaveBeenCalledWith(expect.anything(), 'access.invite_ttl_hours');
    expect(repository.write).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing record', null],
    ['another action', record({ overridden: false }, { action: 'admin_mode.enter' })],
    ['another target', record({ overridden: false }, { targetType: 'user' })],
    ['a malformed before', record(24)],
  ])('answers 409 settings.not_restorable for %s', async (_name, audit) => {
    const { writer } = setup({ audit });
    await expect(rejection(writer.restore(actor, 'audit-0'))).resolves.toEqual({
      status: 409,
      code: 'settings.not_restorable',
    });
  });

  it('removes the stored value of a key nothing reads yet, with the hook and the journal', async () => {
    const { writer, repository, audit, tx } = setup({
      current: 'invite_only',
      audit: record({ overridden: false }, { targetId: 'access.registration_mode' }),
    });
    const hook = vi.fn(() => Promise.resolve());
    writer.registerHook('access.registration_mode', hook);
    await expect(writer.restore(actor, 'audit-0')).resolves.toBe('access.registration_mode');
    expect(repository.remove).toHaveBeenCalledWith(tx, 'access.registration_mode');
    expect(repository.write).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: 'settings.restore',
        before: { overridden: true, value: 'invite_only' },
        after: { overridden: false },
      }),
    );
    expect(hook).toHaveBeenCalledWith(tx, { overridden: false });
  });

  it.each([
    ['an unknown key', 'nope.nothing', [], 404, 'settings.unknown_key'],
    ['an ENV key', 'retention.audit_log_days', [], 409, 'settings.env_only'],
    [
      'a key env locks',
      'access.registration_mode',
      ['access.registration_mode'],
      409,
      'settings.locked_by_env',
    ],
    ['a missing reason', 'retention.message_days', [], 400, 'settings.reason_required'],
  ] as [string, string, SettingKey[], number, string][])(
    'still refuses to remove a stored value for %s',
    async (_name, targetId, locked, status, code) => {
      const { writer, repository } = setup({
        locked,
        audit: record({ overridden: false }, { targetId }),
      });
      await expect(rejection(writer.restore(actor, 'audit-0'))).resolves.toEqual({ status, code });
      expect(repository.transaction).not.toHaveBeenCalled();
    },
  );

  it('answers 409 settings.not_applied when the record holds a value of a key nothing reads yet', async () => {
    // A restore is a write too: even for an override stored before the key was marked, writing
    // it back would pretend again that the value does something.
    const { writer, repository } = setup({
      audit: record(
        { overridden: true, value: { password: false, emailLink: true, github: true } },
        { targetId: 'access.login_methods' },
      ),
    });
    await expect(rejection(writer.restore(actor, 'audit-0'))).resolves.toEqual({
      status: 409,
      code: 'settings.not_applied',
    });
    expect(repository.transaction).not.toHaveBeenCalled();
  });
});
