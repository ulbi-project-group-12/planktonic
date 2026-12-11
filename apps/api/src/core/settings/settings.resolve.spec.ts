import { describe, expect, it } from 'vitest';
import { validateEnv } from '../config/env.js';
import { assertEnvLocks, resolveSetting, type SettingOverride } from './settings.resolve.js';

const env = validateEnv({
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  // Required since UL-260; any well-formed values do.
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
});

function override(value: unknown): SettingOverride {
  return { value, version: 3, updatedAt: new Date('2026-12-10T12:00:00Z'), updatedBy: null };
}

describe('resolveSetting (ADR-0007 §5: env → database → default)', () => {
  it('falls back to the default', () => {
    expect(resolveSetting('access.invite_ttl_hours', env, {}, undefined)).toEqual({
      value: 24,
      source: 'default',
      lockedByEnv: false,
      override: null,
    });
  });

  it('takes the database override over the default', () => {
    const stored = override(48);
    expect(resolveSetting('access.invite_ttl_hours', env, {}, stored)).toEqual({
      value: 48,
      source: 'db',
      lockedByEnv: false,
      override: stored,
    });
  });

  it('reads the legacy singular 2FA key when the ring is unset (UL-482)', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const legacy = validateEnv({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      TWO_FACTOR_ENCRYPTION_KEY: key,
    });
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
      override: null,
    });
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
