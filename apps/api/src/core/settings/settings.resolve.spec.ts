import { describe, expect, it } from 'vitest';
import { validateEnv } from '../config/env.js';
import { assertEnvLocks, resolveSetting, type SettingOverride } from './settings.resolve.js';

const BASE_ENV = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  // Required since UL-260; any well-formed values do.
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
};
const env = validateEnv(BASE_ENV);

function override(value: unknown): SettingOverride {
  return { value, version: 3, updatedAt: new Date('2026-12-10T12:00:00Z'), updatedBy: null };
}

describe('resolveSetting (ADR-0007 §5: env → database → default)', () => {
  it('falls back to the default', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, undefined)).toEqual({
      value: 24,
      source: 'default',
      lockedByEnv: false,
      isSet: false,
      override: null,
    });
  });

  it('takes the database override over the default', () => {
    const stored = override(48);
    expect(resolveSetting('access.invite_ttl_hours', env, {}, stored)).toEqual({
      value: 48,
      source: 'db',
      lockedByEnv: false,
      isSet: true,
      override: stored,
    });
  });

  it('reads the legacy singular 2FA key when the ring is unset (UL-482)', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const legacy = validateEnv({ ...BASE_ENV, TWO_FACTOR_ENCRYPTION_KEY: key });
    expect(resolveSetting('security.two_factor_encryption_key', legacy, {}, undefined).value).toBe(
      key,
    );
    expect(resolveSetting('security.two_factor_encryption_key', env, {}, undefined).value).toBe(
      null,
    );
  });

  it('lets env win over the database and lock the key', () => {
    const resolved = resolveSetting(
      'access.invite_ttl_hours',
      env,
      { SETTING_ACCESS__INVITE_TTL_HOURS: '12' },
      override(48),
    );
    expect(resolved).toMatchObject({ value: 12, source: 'env', lockedByEnv: true });
    expect(resolved.override?.value).toBe(48);
  });

  it('reads an existing variable as the lock of its key', () => {
    expect(
      resolveSetting('maintenance.enabled', env, { MAINTENANCE_MODE: 'true' }, undefined),
    ).toMatchObject({ value: true, source: 'env', lockedByEnv: true });
  });

  it('reads text as text and other values as JSON', () => {
    expect(
      resolveSetting(
        'access.registration_mode',
        env,
        {
          SETTING_ACCESS__REGISTRATION_MODE: 'invite_only',
        },
        undefined,
      ).value,
    ).toBe('invite_only');
    expect(
      resolveSetting(
        'access.email_domain_allowlist',
        env,
        {
          SETTING_ACCESS__EMAIL_DOMAIN_ALLOWLIST: '["example.com"]',
        },
        undefined,
      ).value,
    ).toEqual(['example.com']);
  });

  it('treats an empty variable as unset', () => {
    expect(
      resolveSetting('maintenance.enabled', env, { MAINTENANCE_MODE: '' }, undefined).source,
    ).toBe('default');
  });

  it('ignores an override that no longer fits its schema or ceiling', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, override('soon'))).toMatchObject({
      value: 24,
      source: 'default',
    });
    const tooBig = override(env.FILE_MAX_SIZE_MB_CEILING + 1);
    expect(resolveSetting('files.max_size_mb', env, {}, tooBig)).toMatchObject({
      value: env.FILE_MAX_SIZE_MB_CEILING,
      source: 'default',
      override: tooBig,
    });
  });

  it('reads ENV keys from the validated env only', () => {
    expect(resolveSetting('security.admin_mode_ttl_minutes', env, {}, undefined)).toEqual({
      value: 60,
      source: 'env',
      lockedByEnv: true,
      isSet: false,
      override: null,
    });
  });
});

describe('resolveSetting isSet (UL-588)', () => {
  it('is false for a database key at its default', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, undefined).isSet).toBe(false);
  });

  it('is true for a database key with a stored override', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, override(48)).isSet).toBe(true);
  });

  it('is false again when the stored override no longer fits and the default applies', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, override('soon')).isSet).toBe(false);
  });

  it('is true for a database key locked by its env variable', () => {
    const raw = { SETTING_ACCESS__INVITE_TTL_HOURS: '12' };
    expect(resolveSetting('access.invite_ttl_hours', env, raw, undefined).isSet).toBe(true);
  });

  it.each(['', '   ', '\t\n'])(
    'does not lock a database key with a blank variable (%j)',
    (blank) => {
      const raw = { SETTING_ACCESS__INVITE_TTL_HOURS: blank };
      expect(resolveSetting('access.invite_ttl_hours', env, raw, override(48))).toMatchObject({
        value: 48,
        source: 'db',
        lockedByEnv: false,
        isSet: true,
      });
      expect(resolveSetting('access.invite_ttl_hours', env, raw, undefined)).toMatchObject({
        source: 'default',
        isSet: false,
      });
    },
  );

  it('is true for an ENV key whose variable has text', () => {
    const withValue = validateEnv({ ...BASE_ENV, ADMIN_MODE_TTL_MINUTES: '30' });
    const raw = { ADMIN_MODE_TTL_MINUTES: '30' };
    expect(
      resolveSetting('security.admin_mode_ttl_minutes', withValue, raw, undefined),
    ).toMatchObject({ value: 30, isSet: true });
  });

  it.each(['', '   '])(
    'is false for an ENV key whose variable is blank (%j), despite the schema default',
    (blank) => {
      const raw = { ADMIN_MODE_TTL_MINUTES: blank };
      expect(resolveSetting('security.admin_mode_ttl_minutes', env, raw, undefined)).toMatchObject({
        value: 60,
        isSet: false,
      });
    },
  );

  it('counts the deprecated spelling of an ENV key as set while it is the one in use', () => {
    const key = 'security.two_factor_encryption_key';
    expect(resolveSetting(key, env, {}, undefined).isSet).toBe(false);
    const legacy = { TWO_FACTOR_ENCRYPTION_KEY: 'any-text' };
    expect(resolveSetting(key, env, legacy, undefined).isSet).toBe(true);
    const current = { TWO_FACTOR_ENCRYPTION_KEYS: 'any-text', TWO_FACTOR_ENCRYPTION_KEY: '' };
    expect(resolveSetting(key, env, current, undefined).isSet).toBe(true);
    expect(resolveSetting(key, env, { TWO_FACTOR_ENCRYPTION_KEY: '  ' }, undefined).isSet).toBe(
      false,
    );
  });

  it('is false for an unset secret ENV key', () => {
    expect(
      resolveSetting('observability.sentry_dsn', env, { SENTRY_DSN: '' }, undefined).isSet,
    ).toBe(false);
  });
});

describe('assertEnvLocks', () => {
  it('accepts valid locks', () => {
    expect(() => {
      assertEnvLocks(env, { MAINTENANCE_MODE: 'false', SETTING_MESSAGES__MAX_LENGTH: '4000' });
    }).not.toThrow();
  });

  it('fails the boot on a lock that does not fit, naming the variable', () => {
    expect(() => {
      assertEnvLocks(env, { SETTING_MESSAGES__MAX_LENGTH: 'many' });
    }).toThrow(/SETTING_MESSAGES__MAX_LENGTH/);
    expect(() => {
      assertEnvLocks(env, { SETTING_IMPERSONATION__ENABLED: 'true' });
    }).toThrow(/IMPERSONATION_ENABLED/);
  });
});
