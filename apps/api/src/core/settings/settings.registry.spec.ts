import { describe, expect, it } from 'vitest';
import { PASSWORD_RESET_TTL_MINUTES } from '@app/contracts';
import { envSchema, validateEnv } from '../config/env.js';
import {
  definitionOf,
  envNameOf,
  isSettingKey,
  PASSWORD_MIN_LENGTH_FLOOR,
  SETTING_CATEGORIES,
  SETTINGS,
  type SettingKey,
} from './settings.registry.js';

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
const keys = Object.keys(SETTINGS) as SettingKey[];

describe('settings registry', () => {
  it('covers categories A–O of the research; J and L are actions only', () => {
    const used = new Set(keys.map((key) => definitionOf(key).category));
    const expected = Object.keys(SETTING_CATEGORIES).filter((c) => c !== 'J' && c !== 'L');
    expect([...used].sort()).toEqual(expected.sort());
  });

  it.each(keys)('%s has a default its own schema accepts', (key) => {
    const definition = definitionOf(key);
    if (definition.storage === 'ENV') return;
    const value = definition.default(env);
    expect(definition.schema.safeParse(value).success).toBe(true);
    expect(definition.check?.(value, env) ?? null).toBeNull();
  });

  it.each(keys.filter((key) => definitionOf(key).storage === 'ENV'))(
    '%s reads a variable the env schema knows',
    (key) => {
      expect(Object.keys(envSchema.shape)).toContain(envNameOf(key));
    },
  );

  it('keeps the defences against a hijacked admin account in env only', () => {
    for (const key of [
      'retention.audit_log_days',
      'security.admin_mode_ttl_minutes',
      'security.admin_ip_allowlist',
      'security.impersonation_allowed',
    ] as const) {
      expect(definitionOf(key).storage).toBe('ENV');
    }
  });

  it('names the env lock of a database key after the key, or its existing variable', () => {
    expect(envNameOf('access.registration_mode')).toBe('SETTING_ACCESS__REGISTRATION_MODE');
    expect(envNameOf('maintenance.enabled')).toBe('MAINTENANCE_MODE');
    expect(envNameOf('product.name')).toBe('SETTING_PRODUCT__NAME');
  });

  it('never lets the password minimum go below the code floor', () => {
    const { schema } = SETTINGS['security.password_min_length'];
    expect(schema.safeParse(PASSWORD_MIN_LENGTH_FLOOR - 1).success).toBe(false);
    expect(schema.safeParse(PASSWORD_MIN_LENGTH_FLOOR).success).toBe(true);
  });

  it('keeps files.max_size_mb under the infrastructure ceiling', () => {
    const { check } = SETTINGS['files.max_size_mb'];
    expect(check?.(env.FILE_MAX_SIZE_MB_CEILING, env) ?? null).toBeNull();
    expect(check?.(env.FILE_MAX_SIZE_MB_CEILING + 1, env) ?? null).toMatch(/ceiling/);
  });

  it('lets the admin switch impersonation off but never on against IMPERSONATION_ENABLED', () => {
    const { check } = SETTINGS['impersonation.enabled'];
    expect(check?.(false, { ...env, IMPERSONATION_ENABLED: false }) ?? null).toBeNull();
    expect(check?.(true, { ...env, IMPERSONATION_ENABLED: false }) ?? null).toMatch(
      /IMPERSONATION_ENABLED/,
    );
    expect(check?.(true, { ...env, IMPERSONATION_ENABLED: true }) ?? null).toBeNull();
  });

  it('asks for a reason on destructive global switches', () => {
    for (const key of ['maintenance.enabled', 'ai.enabled', 'retention.message_days'] as const) {
      expect(SETTINGS[key].requiresReason).toBe(true);
    }
  });

  it('recognises only registered keys', () => {
    expect(isSettingKey('maintenance.enabled')).toBe(true);
    expect(isSettingKey('constructor')).toBe(false);
    expect(isSettingKey('maintenance')).toBe(false);
  });

  it('pins the password reset lifetime and rate-limit defaults', () => {
    expect(SETTINGS['access.password_reset_ttl_minutes'].default(env)).toBe(
      PASSWORD_RESET_TTL_MINUTES,
    );
    expect(SETTINGS['rate_limits.ai_request'].default(env)).toEqual([
      { limit: 10, windowMs: 10 * 60_000 },
    ]);
    expect(SETTINGS['rate_limits.password_reset'].default(env)).toEqual({
      requestPerEmail: [
        { limit: 3, windowMs: 15 * 60_000 },
        { limit: 10, windowMs: 24 * 60 * 60_000 },
      ],
      requestPerIp: [
        { limit: 10, windowMs: 15 * 60_000 },
        { limit: 50, windowMs: 24 * 60 * 60_000 },
      ],
      confirmPerIp: [{ limit: 30, windowMs: 15 * 60_000 }],
    });
  });

  it('refuses two AI request windows of one length, and still accepts them for an older key', () => {
    const { schema } = SETTINGS['rate_limits.ai_request'];
    const short = { limit: 10, windowMs: 60_000 };

    expect(schema.safeParse([short, { limit: 50, windowMs: 3_600_000 }]).success).toBe(true);
    expect(schema.safeParse([short, { limit: 50, windowMs: 60_000 }]).success).toBe(false);
    // Stored values of the older keys stay valid (a rejected one would fall back to defaults).
    expect(
      SETTINGS['rate_limits.github_oauth'].schema.safeParse({
        startPerIp: [short, short],
        completePerIp: [short],
      }).success,
    ).toBe(true);
  });
});
