import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { type Env, validateEnv } from '../../core/config/env.js';
import type { SettingKey } from '../../core/settings/settings.registry.js';
import {
  type RawEnvironment,
  resolveSetting,
  type SettingOverride,
} from '../../core/settings/settings.resolve.js';
import type { SettingsService } from '../../core/settings/settings.service.js';
import type { SettingsWriter } from '../../core/settings/settings.writer.js';
import { AdminSettingsService } from './admin-settings.service.js';

const BASE_ENV = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
};

/** The admin service over the real resolver: `raw` is process.env as compose would pass it. */
function admin(
  raw: RawEnvironment,
  overrides: Partial<Record<SettingKey, unknown>> = {},
): AdminSettingsService {
  const env: Env = validateEnv({ ...BASE_ENV, ...raw });
  const stored = (key: SettingKey): SettingOverride | undefined =>
    Object.hasOwn(overrides, key)
      ? { value: overrides[key], version: 1, updatedAt: new Date(0), updatedBy: null }
      : undefined;
  const settings = {
    describe: (key: SettingKey) => resolveSetting(key, env, raw, stored(key)),
  } as unknown as SettingsService;
  const config = {
    get: (name: keyof Env) => env[name],
  } as unknown as ConfigService<Env, true>;
  return new AdminSettingsService(settings, {} as SettingsWriter, config);
}

describe('AdminSettingsService isSet (UL-588)', () => {
  describe('ENV keys', () => {
    it('is set when the variable has text', () => {
      const view = admin({ ADMIN_MODE_TTL_MINUTES: '30' }).view('security.admin_mode_ttl_minutes');
      expect(view).toMatchObject({ value: 30, source: 'env', isSet: true });
    });

    it('is not set when only the schema default supplies the value', () => {
      const view = admin({}).view('security.admin_mode_ttl_minutes');
      expect(view).toMatchObject({ value: 60, isSet: false });
    });

    it("is not set for an empty variable, as compose's ${VAR:-} passes it", () => {
      const view = admin({ ADMIN_MODE_TTL_MINUTES: '' }).view('security.admin_mode_ttl_minutes');
      expect(view).toMatchObject({ value: 60, isSet: false });
    });

    it('reports a set secret without sending it, and an empty one as not set', () => {
      const dsn = 'https://key@o1.ingest.sentry.io/1';
      expect(admin({ SENTRY_DSN: dsn }).view('observability.sentry_dsn')).toMatchObject({
        value: null,
        secret: true,
        isSet: true,
      });
      expect(admin({ SENTRY_DSN: '' }).view('observability.sentry_dsn')).toMatchObject({
        value: null,
        secret: true,
        isSet: false,
      });
    });
  });

  describe('database keys', () => {
    it('is not set at the registry default', () => {
      const view = admin({}).view('access.invite_ttl_hours');
      expect(view).toMatchObject({ value: 24, source: 'default', isSet: false });
    });

    it('exposes the notApplied mark of a key nothing reads, and its absence on a read key', () => {
      expect(admin({}).view('access.registration_mode')).toMatchObject({
        notApplied: true,
        readOnly: false,
      });
      expect(admin({}).view('access.invite_ttl_hours')).toMatchObject({ notApplied: false });
    });

    it('exposes the notApplied mark of an ENV key nothing enforces', () => {
      expect(admin({}).view('security.admin_ip_allowlist')).toMatchObject({
        notApplied: true,
        readOnly: true,
      });
      expect(admin({}).view('security.admin_mode_ttl_minutes')).toMatchObject({
        notApplied: false,
      });
    });

    it('marks every key of the list one way or the other', () => {
      for (const view of admin({}).list()) {
        expect(typeof view.notApplied).toBe('boolean');
      }
      expect(
        admin({})
          .list()
          .filter((view) => view.notApplied).length,
      ).toBeGreaterThan(0);
    });

    it('is set by a stored override', () => {
      const view = admin({}, { 'access.invite_ttl_hours': 48 }).view('access.invite_ttl_hours');
      expect(view).toMatchObject({ value: 48, source: 'db', isSet: true });
    });

    it('is set by an env lock', () => {
      const view = admin({ SETTING_ACCESS__INVITE_TTL_HOURS: '12' }).view(
        'access.invite_ttl_hours',
      );
      expect(view).toMatchObject({ value: 12, source: 'env', lockedByEnv: true, isSet: true });
    });

    it.each(['', '   '])('is not set (nor locked) by a blank env lock (%j)', (blank) => {
      const view = admin({ SETTING_ACCESS__INVITE_TTL_HOURS: blank }).view(
        'access.invite_ttl_hours',
      );
      expect(view).toMatchObject({ source: 'default', lockedByEnv: false, isSet: false });
    });
  });
});
