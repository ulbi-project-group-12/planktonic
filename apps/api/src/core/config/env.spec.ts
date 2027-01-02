import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import webPush from 'web-push';
import {
  appPublicUrl,
  isNativeRedirectUri,
  parsePasskeyOrigins,
  aiKeyRingFromEnv,
  parseTwoFactorKeyRing,
  twoFactorKeyRingFromEnv,
  resolveMailTransport,
  validateEnv as validateRawEnv,
} from './env.js';

// Object storage is required (UL-260): every case below starts from a complete S3 set, and the
// S3 cases at the end remove or break one variable at a time.
const S3_ENV = {
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
} as const;
const S3_PARSED = { ...S3_ENV, S3_FORCE_PATH_STYLE: false };

/** validateEnv with the S3 set added under `raw`. */
function validateEnv(raw: Record<string, unknown>) {
  return validateRawEnv({ ...S3_ENV, ...raw });
}

/** The message validateEnv throws for `raw`; fails the test if it does not throw. */
function errorOf(raw: Record<string, unknown>): string {
  try {
    validateEnv(raw);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected validateEnv to throw');
}

// Required connection URLs; tests of other variables start from valid values.
const DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
const REDIS_URL = 'redis://localhost:6379';
// Required in production: a fixed dummy key (32 ASCII bytes), base64-encoded at runtime.
const TWO_FACTOR_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);

describe('validateEnv', () => {
  it('defaults NODE_ENV to development, API_PORT to 3001 and API_HOST to loopback', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL })).toEqual({
      NODE_ENV: 'development',
      API_PORT: 3001,
      API_HOST: '127.0.0.1',
      API_METRICS_ENABLED: false,
      API_METRICS_PORT: 9464,
      API_METRICS_HOST: '127.0.0.1',
      WORKER_METRICS_PORT: 9465,
      DATABASE_URL,
      REDIS_URL,
      MOBILE_MIN_VERSION_IOS: '0.0.0',
      MOBILE_MIN_VERSION_ANDROID: '0.0.0',
      FILE_DOWNLOAD_URL_TTL_SECONDS: 120,
      ADMIN_MODE_TTL_MINUTES: 60,
      IMPERSONATION_ENABLED: false,
      FILE_MAX_SIZE_MB_CEILING: 100,
      SETTINGS_SNAPSHOT_MAX_AGE_SECONDS: 30,
      TWO_FACTOR_RECOVERY_DELAY_SECONDS: 24 * 60 * 60,
      REALTIME_DEBUG: false,
      QUEUE_DEBUG: false,
      ...S3_PARSED,
      WORKER_SHUTDOWN_TIMEOUT_MS: 25_000,
      VOICE_ACCESS_PROTOCOL: 'legacy',
    });
  });

  it('treats empty values as unset, as .env.example documents', () => {
    expect(
      validateEnv({
        NODE_ENV: '',
        API_PORT: '',
        API_HOST: '',
        API_METRICS_ENABLED: '',
        API_METRICS_PORT: '',
        API_METRICS_HOST: '',
        DATABASE_URL,
        REDIS_URL,
      }),
    ).toEqual({
      NODE_ENV: 'development',
      API_PORT: 3001,
      API_HOST: '127.0.0.1',
      API_METRICS_ENABLED: false,
      API_METRICS_PORT: 9464,
      API_METRICS_HOST: '127.0.0.1',
      WORKER_METRICS_PORT: 9465,
      DATABASE_URL,
      REDIS_URL,
      MOBILE_MIN_VERSION_IOS: '0.0.0',
      MOBILE_MIN_VERSION_ANDROID: '0.0.0',
      FILE_DOWNLOAD_URL_TTL_SECONDS: 120,
      ADMIN_MODE_TTL_MINUTES: 60,
      IMPERSONATION_ENABLED: false,
      FILE_MAX_SIZE_MB_CEILING: 100,
      SETTINGS_SNAPSHOT_MAX_AGE_SECONDS: 30,
      TWO_FACTOR_RECOVERY_DELAY_SECONDS: 24 * 60 * 60,
      REALTIME_DEBUG: false,
      QUEUE_DEBUG: false,
      ...S3_PARSED,
      WORKER_SHUTDOWN_TIMEOUT_MS: 25_000,
      VOICE_ACCESS_PROTOCOL: 'legacy',
    });
  });

  it('takes API_HOST from the environment (the image sets 0.0.0.0)', () => {
    expect(validateEnv({ API_HOST: '0.0.0.0', DATABASE_URL, REDIS_URL }).API_HOST).toBe('0.0.0.0');
  });

  it('rejects a blank API_HOST, naming the variable', () => {
    expect(errorOf({ API_HOST: '   ', DATABASE_URL, REDIS_URL })).toContain('API_HOST');
  });

  it('leaves API_LOG_LEVEL unset by default, so the logging module picks the level', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL }).API_LOG_LEVEL).toBeUndefined();
    expect(
      validateEnv({ API_LOG_LEVEL: '', DATABASE_URL, REDIS_URL }).API_LOG_LEVEL,
    ).toBeUndefined();
  });

  it.each(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])(
    'accepts API_LOG_LEVEL=%s',
    (level) => {
      expect(validateEnv({ API_LOG_LEVEL: level, DATABASE_URL, REDIS_URL }).API_LOG_LEVEL).toBe(
        level,
      );
    },
  );

  it.each(['verbose', 'INFO', 'log', '30'])(
    'rejects API_LOG_LEVEL=%s, naming the variable and not the value',
    (level) => {
      const message = errorOf({ API_LOG_LEVEL: level, DATABASE_URL, REDIS_URL });
      expect(message).toContain('API_LOG_LEVEL');
      expect(message).not.toContain(`"${level}"`);
    },
  );

  it('coerces API_PORT to a number', () => {
    expect(validateEnv({ API_PORT: '4000', DATABASE_URL, REDIS_URL }).API_PORT).toBe(4000);
  });

  // Each value is one no rule message can contain (no bare digit like '0'), so the leak check
  // tests for a leak, not for zod's wording: not a number, below the minimum, above the maximum.
  it.each(['99999x', '-12345', '99999'])(
    'rejects API_PORT %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ API_PORT: value, DATABASE_URL, REDIS_URL });
      expect(message).toContain('API_PORT');
      expect(message).not.toContain(value);
    },
  );

  it('coerces API_METRICS_PORT to a number', () => {
    expect(
      validateEnv({ API_METRICS_PORT: '9465', DATABASE_URL, REDIS_URL }).API_METRICS_PORT,
    ).toBe(9465);
  });

  it.each(['99999x', '-12345', '99999'])(
    'rejects API_METRICS_PORT %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ API_METRICS_PORT: value, DATABASE_URL, REDIS_URL });
      expect(message).toContain('API_METRICS_PORT');
      expect(message).not.toContain(value);
    },
  );

  const samePorts = [
    { API_PORT: '9464' },
    { API_METRICS_PORT: '3001' },
    { API_PORT: '4000', API_METRICS_PORT: '4000' },
  ];

  it.each(samePorts)('rejects one port for both listeners when metrics are on: %o', (ports) => {
    expect(errorOf({ ...ports, API_METRICS_ENABLED: 'true', DATABASE_URL, REDIS_URL })).toContain(
      'API_METRICS_PORT: must differ from API_PORT',
    );
  });

  it.each(samePorts.flatMap((ports) => [ports, { ...ports, API_METRICS_ENABLED: 'false' }]))(
    'accepts one port for both settings while metrics are off: %o',
    (env) => {
      expect(validateEnv({ ...env, DATABASE_URL, REDIS_URL }).API_METRICS_ENABLED).toBe(false);
    },
  );

  it.each([
    ['true', true],
    ['false', false],
  ])('parses API_METRICS_ENABLED %s', (value, expected) => {
    expect(
      validateEnv({ API_METRICS_ENABLED: value, DATABASE_URL, REDIS_URL }).API_METRICS_ENABLED,
    ).toBe(expected);
  });

  // Strict: only the two words. `1`, `yes` or another case would otherwise switch metrics off
  // in silence on a server that meant to switch them on.
  it.each(['yes', 'TRUE', 'enabled-please'])(
    'rejects API_METRICS_ENABLED %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ API_METRICS_ENABLED: value, DATABASE_URL, REDIS_URL });
      expect(message).toContain('API_METRICS_ENABLED');
      expect(message).not.toContain(value);
    },
  );

  // Too short for the leak check above: the rule message itself contains these characters.
  it.each(['1', '0', 'on'])('rejects API_METRICS_ENABLED %s', (value) => {
    expect(errorOf({ API_METRICS_ENABLED: value, DATABASE_URL, REDIS_URL })).toContain(
      'API_METRICS_ENABLED',
    );
  });

  it('takes API_METRICS_HOST from the environment', () => {
    expect(
      validateEnv({ API_METRICS_HOST: '0.0.0.0', DATABASE_URL, REDIS_URL }).API_METRICS_HOST,
    ).toBe('0.0.0.0');
  });

  it('rejects a blank API_METRICS_HOST, naming the variable', () => {
    expect(errorOf({ API_METRICS_HOST: '   ', DATABASE_URL, REDIS_URL })).toContain(
      'API_METRICS_HOST',
    );
  });

  it('rejects an unknown NODE_ENV, naming the variable but not the value', () => {
    const message = errorOf({ NODE_ENV: 'staging', DATABASE_URL, REDIS_URL });
    expect(message).toContain('NODE_ENV');
    expect(message).not.toContain('staging');
  });

  it('requires DATABASE_URL', () => {
    expect(errorOf({ REDIS_URL })).toContain('DATABASE_URL');
  });

  it('accepts a postgresql:// DATABASE_URL', () => {
    expect(
      validateEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db', REDIS_URL }).DATABASE_URL,
    ).toBe('postgresql://u:p@localhost:5432/db');
  });

  it.each(['mysql://x', 'postgresql-but-not-a-url'])(
    'rejects DATABASE_URL %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ DATABASE_URL: value, REDIS_URL });
      expect(message).toContain('DATABASE_URL');
      expect(message).not.toContain(value);
    },
  );

  it.each([undefined, ''])('requires a non-empty REDIS_URL (%s)', (value) => {
    expect(errorOf({ DATABASE_URL, REDIS_URL: value })).toContain('REDIS_URL');
  });

  it.each(['redis://localhost:6379', 'rediss://user:password@localhost:6380/0'])(
    'accepts REDIS_URL %s',
    (value) => {
      expect(validateEnv({ DATABASE_URL, REDIS_URL: value }).REDIS_URL).toBe(value);
    },
  );

  it.each(['https://user:secret@localhost:6379', 'redis-but-not-a-url', '   '])(
    'rejects REDIS_URL %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ DATABASE_URL, REDIS_URL: value });
      expect(message).toContain('REDIS_URL');
      expect(message).not.toContain(value);
    },
  );

  it.each([
    ['true', true],
    ['false', false],
    ['', false],
  ])('reads REALTIME_DEBUG %j as %s', (value, expected) => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL, REALTIME_DEBUG: value }).REALTIME_DEBUG).toBe(
      expected,
    );
  });

  it.each([
    ['true', true],
    ['false', false],
    ['', false],
  ])('reads QUEUE_DEBUG %j as %s', (value, expected) => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL, QUEUE_DEBUG: value }).QUEUE_DEBUG).toBe(expected);
  });

  it.each(['1', 'yes', 'TRUE'])(
    'rejects QUEUE_DEBUG %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, QUEUE_DEBUG: value });
      expect(message).toContain('QUEUE_DEBUG');
      expect(message).not.toContain(value);
    },
  );

  it.each(['1', 'yes', 'TRUE'])(
    'rejects REALTIME_DEBUG %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, REALTIME_DEBUG: value });
      expect(message).toContain('REALTIME_DEBUG');
      expect(message).not.toContain(value);
    },
  );

  it('rejects one secret used for both token kinds, without printing it', () => {
    const secret = 'one-shared-signing-secret-of-32-chars-or-more';
    const message = errorOf({
      DATABASE_URL,
      REDIS_URL,
      JWT_ACCESS_SECRET: secret,
      JWT_REFRESH_SECRET: secret,
    });
    expect(message).toContain('JWT_REFRESH_SECRET: must differ from JWT_ACCESS_SECRET');
    expect(message).not.toContain(secret);
  });

  it('accepts different access and refresh secrets', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      JWT_ACCESS_SECRET: 'access-signing-secret-of-32-chars-or-more',
      JWT_REFRESH_SECRET: 'refresh-signing-secret-of-32-chars-or-more',
    });
    expect(env.JWT_REFRESH_SECRET).not.toBe(env.JWT_ACCESS_SECRET);
  });
});

describe('the own AI provider of a workspace (UL-537)', () => {
  const key = Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');
  const base = { DATABASE_URL, REDIS_URL };

  it('starts without its variables, in production too', () => {
    const production = {
      ...base,
      NODE_ENV: 'production',
      MAIL_TRANSPORT: 'disabled',
      TWO_FACTOR_ENCRYPTION_KEY,
    };
    for (const env of [
      validateEnv(production),
      validateEnv({ ...production, AI_KEYS_ENCRYPTION_KEYS: '', AI_BYOK_ALLOWED_HOSTS: '' }),
    ]) {
      expect(env.AI_KEYS_ENCRYPTION_KEYS).toBeUndefined();
      expect(env.AI_BYOK_ALLOWED_HOSTS).toBeUndefined();
      expect(aiKeyRingFromEnv(env)).toBeNull();
    }
  });

  it('reads a key ring, the first key current', () => {
    const env = validateEnv({
      ...base,
      AI_KEYS_ENCRYPTION_KEYS: `v2:${key},v1:${TWO_FACTOR_ENCRYPTION_KEY}`,
    });
    expect(aiKeyRingFromEnv(env)?.currentVersion).toBe('v2');
  });

  it.each([key, `v1:${key.slice(4)}`, `v1:${key},`])('rejects a ring like %s', (value) => {
    const message = errorOf({ ...base, AI_KEYS_ENCRYPTION_KEYS: value });
    expect(message).toContain('AI_KEYS_ENCRYPTION_KEYS: must be comma-separated');
    expect(message).not.toContain(value);
  });

  it('rejects a key the two-factor ring has, whatever its version', () => {
    const message = errorOf({
      ...base,
      TWO_FACTOR_ENCRYPTION_KEY,
      AI_KEYS_ENCRYPTION_KEYS: `v2:${key},v1:${TWO_FACTOR_ENCRYPTION_KEY}`,
    });
    expect(message).toContain('AI_KEYS_ENCRYPTION_KEYS: must not reuse a two-factor key');
    expect(message).not.toContain(TWO_FACTOR_ENCRYPTION_KEY);
  });

  it('rejects an allowed host with a scheme', () => {
    expect(errorOf({ ...base, AI_BYOK_CLOSED_ADDRESSES: 'example.com' })).toContain(
      'AI_BYOK_CLOSED_ADDRESSES: must be comma-separated IP addresses',
    );
    expect(errorOf({ ...base, AI_BYOK_ALLOWED_HOSTS: 'http://ollama:11434' })).toContain(
      'AI_BYOK_ALLOWED_HOSTS: must be comma-separated host',
    );
  });
});

describe('TWO_FACTOR_ENCRYPTION_KEYS (UL-482) and the legacy single key', () => {
  const key = TWO_FACTOR_ENCRYPTION_KEY;
  const keyV2 = Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');
  const ring = `v2:${keyV2},v1:${key}`;

  it('accepts the legacy base64 key of exactly 32 bytes as v1', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, TWO_FACTOR_ENCRYPTION_KEY: key })
        .TWO_FACTOR_ENCRYPTION_KEY,
    ).toBe(key);
  });

  it('accepts a versioned key ring with the current key first', () => {
    const env = validateEnv({ DATABASE_URL, REDIS_URL, TWO_FACTOR_ENCRYPTION_KEYS: ring });

    expect(env.TWO_FACTOR_ENCRYPTION_KEYS).toBe(ring);
    expect(parseTwoFactorKeyRing(env.TWO_FACTOR_ENCRYPTION_KEYS!)?.currentVersion).toBe('v2');
    expect([...(parseTwoFactorKeyRing(ring)?.keys.keys() ?? [])]).toEqual(['v2', 'v1']);
  });

  it.each([
    ['16 bytes', Buffer.alloc(16, 7).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 7).toString('base64')],
    ['a hex key', 'a'.repeat(64)],
    ['not base64', `${key.slice(0, -2)}!=`],
    ['base64url', Buffer.alloc(32, 0xfb).toString('base64url')],
  ])('rejects a legacy key of %s, naming the variable but not the value', (_label, value) => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, TWO_FACTOR_ENCRYPTION_KEY: value });
    expect(message).toContain('TWO_FACTOR_ENCRYPTION_KEY: must be 32 bytes, base64-encoded');
    expect(message).not.toContain(value);
  });

  it.each([
    ['a missing version', key],
    ['a bad version', `v0:${key}`],
    ['a missing key', 'v1:'],
    ['a bad key', `v1:${Buffer.alloc(16, 7).toString('base64')}`],
    ['a duplicate version', `v1:${key},v1:${keyV2}`],
    ['the same key twice', `v2:${key},v1:${key}`],
    ['an empty entry', `v2:${keyV2},`],
  ])('rejects %s in the key ring without echoing it', (_label, value) => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, TWO_FACTOR_ENCRYPTION_KEYS: value });
    expect(message).toContain('TWO_FACTOR_ENCRYPTION_KEYS: must be comma-separated');
    expect(message).not.toContain(value);
  });

  it('rejects the legacy key and the key ring together', () => {
    const message = errorOf({
      DATABASE_URL,
      REDIS_URL,
      TWO_FACTOR_ENCRYPTION_KEY: key,
      TWO_FACTOR_ENCRYPTION_KEYS: ring,
    });
    expect(message).toContain('TWO_FACTOR_ENCRYPTION_KEYS: replaces TWO_FACTOR_ENCRYPTION_KEY');
  });

  it('is required in production and optional elsewhere', () => {
    const production = {
      NODE_ENV: 'production',
      DATABASE_URL,
      REDIS_URL,
      MAIL_TRANSPORT: 'disabled',
    };
    expect(errorOf(production)).toContain('TWO_FACTOR_ENCRYPTION_KEYS: is required in production');
    expect(errorOf({ ...production, TWO_FACTOR_ENCRYPTION_KEYS: '' })).toContain(
      'TWO_FACTOR_ENCRYPTION_KEYS: is required in production',
    );
    expect(
      validateEnv({ ...production, TWO_FACTOR_ENCRYPTION_KEYS: ring }).TWO_FACTOR_ENCRYPTION_KEYS,
    ).toBe(ring);
    // Existing deployments may boot this version once with the singular variable, then migrate.
    expect(
      validateEnv({ ...production, TWO_FACTOR_ENCRYPTION_KEY: key }).TWO_FACTOR_ENCRYPTION_KEY,
    ).toBe(key);
    expect(validateEnv({ DATABASE_URL, REDIS_URL }).TWO_FACTOR_ENCRYPTION_KEYS).toBeUndefined();
    // The hint prints a ring entry, not a bare key the ring would refuse.
    expect(errorOf(production)).toContain('v1:$(openssl rand -base64 32)');
  });

  // @nestjs/config hands an unset-but-declared variable over as '' (compose's `${X:-}`), so the
  // ring must treat '' as absent on either side rather than as a value.
  it('builds the ring from whichever spelling is set when the other one is empty', () => {
    const legacy = twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEYS: '',
      TWO_FACTOR_ENCRYPTION_KEY: key,
    });
    expect(legacy?.currentVersion).toBe('v1');
    expect(legacy?.keys.get('v1')?.toString('base64')).toBe(key);
    expect([...(legacy?.keys.keys() ?? [])]).toEqual(['v1']);

    const versioned = twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEYS: ring,
      TWO_FACTOR_ENCRYPTION_KEY: '',
    });
    expect(versioned?.currentVersion).toBe('v2');
    expect([...(versioned?.keys.keys() ?? [])]).toEqual(['v2', 'v1']);

    expect(
      twoFactorKeyRingFromEnv({ TWO_FACTOR_ENCRYPTION_KEYS: '', TWO_FACTOR_ENCRYPTION_KEY: '' }),
    ).toBeNull();
  });
});

describe('error reporting settings (UL-176)', () => {
  it.each([
    ['https://public@errors.example.test/1'],
    ['http://public@localhost:8000/42'],
    ['https://public@errors.example.test/prefix/1'],
    ['https://public:secret@[::1]:8443/sub/path/7'],
  ])('accepts the DSN %s', (dsn) => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL, SENTRY_DSN: dsn }).SENTRY_DSN).toBe(dsn);
  });

  it('treats an empty DSN as reporting off', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL, SENTRY_DSN: '' }).SENTRY_DSN).toBeUndefined();
  });

  it.each([
    ['no public key', 'https://errors.example.test/1'],
    ['no project id', 'https://public@errors.example.test/'],
    ['a project id that is not a number', 'https://public@errors.example.test/api'],
    ['another scheme', 'ftp://public@errors.example.test/1'],
    ['not a url', 'errors.example.test'],
  ])('stops at startup on a DSN with %s, without echoing it', (_case, dsn) => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, SENTRY_DSN: dsn });
    expect(message).toContain('SENTRY_DSN');
    expect(message).not.toContain(dsn);
  });
});

describe('mail settings (UL-458)', () => {
  const production = {
    NODE_ENV: 'production',
    DATABASE_URL,
    REDIS_URL,
    TWO_FACTOR_ENCRYPTION_KEY,
  };
  const resend = {
    RESEND_API_KEY: 're_test',
    MAIL_FROM: 'App <noreply@example.com>',
    APP_PUBLIC_URL: 'https://app.example.com',
  };

  it('falls back to the log transport outside production', () => {
    expect(resolveMailTransport(validateEnv({ DATABASE_URL, REDIS_URL }))).toBe('log');
    expect(resolveMailTransport(validateEnv({ DATABASE_URL, REDIS_URL, NODE_ENV: 'test' }))).toBe(
      'log',
    );
  });

  it('picks resend or smtp from the variables that are set', () => {
    expect(resolveMailTransport(validateEnv({ DATABASE_URL, REDIS_URL, ...resend }))).toBe(
      'resend',
    );
    expect(
      resolveMailTransport(
        validateEnv({
          DATABASE_URL,
          REDIS_URL,
          SMTP_URL: 'smtp://127.0.0.1:1025',
          MAIL_FROM: 'a@b.c',
        }),
      ),
    ).toBe('smtp');
  });

  it('refuses a production start without a mail decision', () => {
    expect(errorOf(production)).toContain('MAIL_TRANSPORT: production needs');
  });

  it('refuses the log transport in production', () => {
    expect(errorOf({ ...production, MAIL_TRANSPORT: 'log' })).toContain(
      'MAIL_TRANSPORT: log is for development and tests only',
    );
  });

  it('starts production with mail disabled on purpose', () => {
    expect(resolveMailTransport(validateEnv({ ...production, MAIL_TRANSPORT: 'disabled' }))).toBe(
      'disabled',
    );
  });

  it('starts production with resend, a public URL and the product name', () => {
    expect(
      resolveMailTransport(validateEnv({ ...production, ...resend, PRODUCT_NAME: 'Product' })),
    ).toBe('resend');
  });

  it('needs PRODUCT_NAME for letters in production', () => {
    expect(errorOf({ ...production, ...resend })).toContain('PRODUCT_NAME: is required');
  });

  it('names every missing resend setting without echoing values', () => {
    const message = errorOf({ ...production, MAIL_TRANSPORT: 'resend' });
    expect(message).toContain('RESEND_API_KEY: is required');
    expect(message).toContain('MAIL_FROM: is required');
    expect(message).toContain('APP_PUBLIC_URL: is required');
  });

  it('needs SMTP_URL for the smtp transport', () => {
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'a@b.c' }),
    ).toContain('SMTP_URL: is required');
  });

  it.each(['https://app.example.com/?ref=mail', 'https://app.example.com/#x'])(
    'refuses APP_PUBLIC_URL with a query or fragment (%s)',
    (APP_PUBLIC_URL) => {
      expect(errorOf({ DATABASE_URL, REDIS_URL, APP_PUBLIC_URL })).toContain(
        'APP_PUBLIC_URL: must be an origin without a query or fragment',
      );
    },
  );

  it('builds links from APP_PUBLIC_URL without a trailing slash, localhost by default', () => {
    expect(appPublicUrl({ APP_PUBLIC_URL: 'https://app.example.com/' })).toBe(
      'https://app.example.com',
    );
    expect(appPublicUrl({})).toBe('http://localhost:3000');
    // Blank still means unset (defence in depth; ConfigService reads only the validated env).
    expect(appPublicUrl({ APP_PUBLIC_URL: '' })).toBe('http://localhost:3000');
    expect(appPublicUrl({ APP_PUBLIC_URL: '  ' })).toBe('http://localhost:3000');
  });
});

describe('validateEnv GitHub OAuth pairing', () => {
  it('accepts both variables unset and both set', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL }).GITHUB_OAUTH_CLIENT_ID).toBeUndefined();
    const paired = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      GITHUB_OAUTH_CLIENT_ID: 'Iv1.example',
      GITHUB_OAUTH_CLIENT_SECRET: 'secret',
    });
    expect(paired.GITHUB_OAUTH_CLIENT_ID).toBe('Iv1.example');
    expect(paired.GITHUB_OAUTH_CLIENT_SECRET).toBe('secret');
  });

  it('requires APP_PUBLIC_URL in production when the flow is enabled, not otherwise', () => {
    const oauth = { GITHUB_OAUTH_CLIENT_ID: 'Iv1.example', GITHUB_OAUTH_CLIENT_SECRET: 'secret' };
    const prod = { NODE_ENV: 'production', MAIL_TRANSPORT: 'disabled', TWO_FACTOR_ENCRYPTION_KEY };
    // Production + OAuth + no public origin: the callback would be built on localhost.
    expect(errorOf({ DATABASE_URL, REDIS_URL, ...prod, ...oauth })).toContain(
      'APP_PUBLIC_URL: is required for GitHub sign-in in production',
    );
    // Production with the origin set, production without OAuth, and development with OAuth all pass.
    expect(
      validateEnv({
        DATABASE_URL,
        REDIS_URL,
        ...prod,
        APP_PUBLIC_URL: 'https://app.example.com',
        ...oauth,
      }).APP_PUBLIC_URL,
    ).toBe('https://app.example.com');
    expect(validateEnv({ DATABASE_URL, REDIS_URL, ...prod })).toBeTruthy();
    expect(validateEnv({ DATABASE_URL, REDIS_URL, ...oauth })).toBeTruthy();
  });

  it('treats empty values as unset', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      GITHUB_OAUTH_CLIENT_ID: '',
      GITHUB_OAUTH_CLIENT_SECRET: '',
    });
    expect(env.GITHUB_OAUTH_CLIENT_ID).toBeUndefined();
    expect(env.GITHUB_OAUTH_CLIENT_SECRET).toBeUndefined();
  });

  it.each([
    ['id without secret', { GITHUB_OAUTH_CLIENT_ID: 'Iv1.example' }],
    ['secret without id', { GITHUB_OAUTH_CLIENT_SECRET: 'secret' }],
  ])('rejects %s, naming the variable', (_name, patch) => {
    expect(errorOf({ DATABASE_URL, REDIS_URL, ...patch })).toContain('GITHUB_OAUTH_CLIENT');
  });
});

describe('native GitHub sign-in settings (UL-495)', () => {
  it.each([
    ['app.example:/oauth/github', true],
    ['com.example.app://oauth/github', true],
    ['https://app.example.com/api/auth/github/callback/native', true],
    ['http://app.example.com/callback', false],
    ['javascript:alert(1)', false],
    ['https://app.example.com/callback#x', false],
    ['not a url', false],
  ])('%s is a native redirect: %s', (value, expected) => {
    expect(isNativeRedirectUri(value)).toBe(expected);
  });

  it('takes the redirect alone or with its own OAuth App pair', () => {
    const redirect = { GITHUB_OAUTH_NATIVE_REDIRECT_URI: 'app.example:/oauth/github' };
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, ...redirect }).GITHUB_OAUTH_NATIVE_REDIRECT_URI,
    ).toBe('app.example:/oauth/github');
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      ...redirect,
      GITHUB_OAUTH_NATIVE_CLIENT_ID: 'Ov23.native',
      GITHUB_OAUTH_NATIVE_CLIENT_SECRET: 'secret',
    });
    expect(env.GITHUB_OAUTH_NATIVE_CLIENT_ID).toBe('Ov23.native');
  });

  it('rejects a half pair, a pair without a redirect and a bad redirect', () => {
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, GITHUB_OAUTH_NATIVE_CLIENT_ID: 'Ov23.native' }),
    ).toContain('GITHUB_OAUTH_NATIVE_CLIENT_SECRET');
    expect(
      errorOf({
        DATABASE_URL,
        REDIS_URL,
        GITHUB_OAUTH_NATIVE_CLIENT_ID: 'Ov23.native',
        GITHUB_OAUTH_NATIVE_CLIENT_SECRET: 'secret',
      }),
    ).toContain('GITHUB_OAUTH_NATIVE_REDIRECT_URI');
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, GITHUB_OAUTH_NATIVE_REDIRECT_URI: 'http://x.example/cb' }),
    ).toContain('GITHUB_OAUTH_NATIVE_REDIRECT_URI');
  });
});

describe('native app settings (UL-493)', () => {
  it('takes a minimum version and a store page per platform', () => {
    expect(
      validateEnv({
        DATABASE_URL,
        REDIS_URL,
        MOBILE_MIN_VERSION_IOS: '1.10.0',
        MOBILE_MIN_VERSION_ANDROID: '2.0.1',
        MOBILE_STORE_URL_IOS: 'https://apps.apple.com/app/id1',
        MOBILE_STORE_URL_ANDROID: '',
      }),
    ).toMatchObject({
      MOBILE_MIN_VERSION_IOS: '1.10.0',
      MOBILE_MIN_VERSION_ANDROID: '2.0.1',
      MOBILE_STORE_URL_IOS: 'https://apps.apple.com/app/id1',
    });
  });

  it.each(['1.4', 'v1.4.0', '1.4.0-beta', '01.0.0'])(
    'rejects the minimum version %s, naming the variable',
    (value) => {
      expect(errorOf({ DATABASE_URL, REDIS_URL, MOBILE_MIN_VERSION_ANDROID: value })).toContain(
        'MOBILE_MIN_VERSION_ANDROID: must be a version like 1.4.0',
      );
    },
  );

  it.each([
    'http://apps.apple.com/app/id1',
    'apps.apple.com',
    'https://apps.apple.com/app/my app/id1',
    'https://apps.apple.com/app/id1\t',
    ' https://apps.apple.com/app/id1',
  ])('rejects the store page %s, naming the variable', (value) => {
    expect(errorOf({ DATABASE_URL, REDIS_URL, MOBILE_STORE_URL_IOS: value })).toContain(
      'MOBILE_STORE_URL_IOS',
    );
  });

  it('names whitespace in a store page as the reason', () => {
    expect(
      errorOf({
        DATABASE_URL,
        REDIS_URL,
        MOBILE_STORE_URL_ANDROID: 'https://play.google.com/store/apps/details?id=a b',
      }),
    ).toContain('MOBILE_STORE_URL_ANDROID: must be an https URL without spaces');
  });

  it('keeps a percent-encoded space in a store page', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, MOBILE_STORE_URL_IOS: 'https://a.example/x%20y' }),
    ).toMatchObject({ MOBILE_STORE_URL_IOS: 'https://a.example/x%20y' });
  });

  describe('push keys (UL-497)', () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const apns = {
      APNS_KEY_ID: 'KEY1234567',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_BUNDLE_ID: 'app.example.ios',
      APNS_PRIVATE_KEY: pem,
    };

    it('accepts a full APNs set, with the key on one line and literal \\n', () => {
      const env = validateEnv({
        DATABASE_URL,
        REDIS_URL,
        ...apns,
        APNS_PRIVATE_KEY: pem.trim().replaceAll('\n', '\\n'),
      });
      expect(env.APNS_PRIVATE_KEY).toBe(pem.trim());
      expect(env.APNS_ENVIRONMENT).toBeUndefined();
    });

    it('names the missing variables of a partial set', () => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, APNS_KEY_ID: 'KEY1234567' });
      expect(message).toContain('APNS_TEAM_ID: is required together with APNS_KEY_ID');
      expect(message).toContain('APNS_PRIVATE_KEY');
      expect(errorOf({ DATABASE_URL, REDIS_URL, FCM_PROJECT_ID: 'demo' })).toContain(
        'FCM_PRIVATE_KEY',
      );
    });

    it('refuses a key of the wrong kind for its service', () => {
      const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      });
      expect(errorOf({ DATABASE_URL, REDIS_URL, ...apns, APNS_PRIVATE_KEY: rsa })).toContain(
        'APNS_PRIVATE_KEY: must be a P-256 (ES256) key',
      );
      expect(
        errorOf({
          DATABASE_URL,
          REDIS_URL,
          FCM_PROJECT_ID: 'demo',
          FCM_CLIENT_EMAIL: 'push@demo.iam.gserviceaccount.com',
          FCM_PRIVATE_KEY: pem,
        }),
      ).toContain('FCM_PRIVATE_KEY: must be an RSA private key');
    });

    it('refuses a private key that does not parse, without echoing it', () => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, ...apns, APNS_PRIVATE_KEY: 'not-a-key' });
      expect(message).toContain('APNS_PRIVATE_KEY: must be a PEM private key');
      expect(message).not.toContain('not-a-key');
    });
  });
});

describe('passkey settings', () => {
  const APK = `android:apk-key-hash:${'A'.repeat(42)}w`;

  it('lowercases the relying-party id', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, PASSKEY_RP_ID: 'Example.COM' }).PASSKEY_RP_ID,
    ).toBe('example.com');
  });

  it.each(['https://example.com/', 'localhost:3000', 'a b.app'])(
    'refuses %s as a relying-party id',
    (value) => {
      expect(errorOf({ DATABASE_URL, REDIS_URL, PASSKEY_RP_ID: value })).toContain('PASSKEY_RP_ID');
    },
  );

  it('accepts https origins and an APK signing hash', () => {
    const value = `https://www.example.com, ${APK}`;
    expect(validateEnv({ DATABASE_URL, REDIS_URL, PASSKEY_EXTRA_ORIGINS: value })).toMatchObject({
      PASSKEY_EXTRA_ORIGINS: value,
    });
    expect(parsePasskeyOrigins(value)).toEqual(['https://www.example.com', APK]);
    expect(parsePasskeyOrigins(undefined)).toEqual([]);
  });

  it.each([
    'http://example.com',
    'https://example.com/login',
    'android:apk-key-hash:short',
    'example.com',
  ])('refuses the extra origin %s', (value) => {
    expect(errorOf({ DATABASE_URL, REDIS_URL, PASSKEY_EXTRA_ORIGINS: value })).toContain(
      'PASSKEY_EXTRA_ORIGINS',
    );
  });
});

describe('Sign in with Apple settings (UL-522)', () => {
  const key = {
    APPLE_SIGNIN_TEAM_ID: 'TEAM123456',
    APPLE_SIGNIN_KEY_ID: 'KEY1234567',
    APPLE_SIGNIN_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nMIGT\\n-----END PRIVATE KEY-----',
  };

  it('takes the iOS id alone with the key, and the Services ID with its return URL', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, APPLE_SIGNIN_BUNDLE_ID: 'app.ios', ...key })
        .APPLE_SIGNIN_BUNDLE_ID,
    ).toBe('app.ios');
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      APPLE_SIGNIN_SERVICES_ID: 'app.web',
      APPLE_SIGNIN_WEB_REDIRECT_URI: 'https://app.example.com/login',
      ...key,
    });
    expect(env.APPLE_SIGNIN_SERVICES_ID).toBe('app.web');
  });

  it('needs the whole key with either id', () => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, APPLE_SIGNIN_BUNDLE_ID: 'app.ios' });
    expect(message).toContain('APPLE_SIGNIN_TEAM_ID');
    expect(message).toContain('APPLE_SIGNIN_KEY_ID');
    expect(message).toContain('APPLE_SIGNIN_PRIVATE_KEY');
  });

  it('rejects a Services ID without its return URL, and malformed key parts', () => {
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, APPLE_SIGNIN_SERVICES_ID: 'app.web', ...key }),
    ).toContain('APPLE_SIGNIN_WEB_REDIRECT_URI');
    expect(errorOf({ DATABASE_URL, REDIS_URL, ...key, APPLE_SIGNIN_TEAM_ID: 'team' })).toContain(
      'APPLE_SIGNIN_TEAM_ID',
    );
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, ...key, APPLE_SIGNIN_PRIVATE_KEY: 'not a pem' }),
    ).toContain('APPLE_SIGNIN_PRIVATE_KEY');
  });

  it('never echoes the private key in an error', () => {
    const secret = '-----BEGIN RSA KEY----- super-secret-material';
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, ...key, APPLE_SIGNIN_PRIVATE_KEY: secret }),
    ).not.toContain('super-secret-material');
  });
});

describe('APPLE_SIGNIN_ANDROID_REDIRECT_URI (UL-525)', () => {
  const apple = {
    DATABASE_URL,
    REDIS_URL,
    APPLE_SIGNIN_SERVICES_ID: 'com.example.web',
    APPLE_SIGNIN_WEB_REDIRECT_URI: 'https://example.com/login',
    APPLE_SIGNIN_TEAM_ID: 'ABCDE12345',
    APPLE_SIGNIN_KEY_ID: 'KEY1234567',
    APPLE_SIGNIN_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nx\\n-----END PRIVATE KEY-----',
  };

  it.each(['app.example:/oauth/apple', 'https://example.com/oauth/apple'])(
    'accepts the deep link %s',
    (value) => {
      expect(
        validateEnv({ ...apple, APPLE_SIGNIN_ANDROID_REDIRECT_URI: value })
          .APPLE_SIGNIN_ANDROID_REDIRECT_URI,
      ).toBe(value);
    },
  );

  it.each([
    'http://example.com/oauth/apple',
    'javascript:alert(1)',
    'app.example:/oauth/apple?x=1',
    'app.example:/oauth/apple#x',
    'not a url',
  ])('refuses the deep link %s', (value) => {
    expect(errorOf({ ...apple, APPLE_SIGNIN_ANDROID_REDIRECT_URI: value })).toContain(
      'APPLE_SIGNIN_ANDROID_REDIRECT_URI',
    );
  });

  it('needs the Services ID', () => {
    expect(
      errorOf({
        DATABASE_URL,
        REDIS_URL,
        APPLE_SIGNIN_ANDROID_REDIRECT_URI: 'app.example:/oauth/apple',
      }),
    ).toContain('APPLE_SIGNIN_ANDROID_REDIRECT_URI');
  });
});

describe('web push settings (UL-361)', () => {
  // A throwaway pair made per run, never a real deployment's key.
  const { publicKey, privateKey } = webPush.generateVAPIDKeys();
  const VAPID_SUBJECT = 'mailto:ops@example.com';

  it('reads a full VAPID set', () => {
    expect(
      validateEnv({
        DATABASE_URL,
        REDIS_URL,
        VAPID_PUBLIC_KEY: publicKey,
        VAPID_PRIVATE_KEY: privateKey,
        VAPID_SUBJECT,
      }),
    ).toMatchObject({
      VAPID_PUBLIC_KEY: publicKey,
      VAPID_PRIVATE_KEY: privateKey,
      VAPID_SUBJECT,
    });
  });

  it('leaves web push off when all three are empty', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      VAPID_PUBLIC_KEY: '',
      VAPID_PRIVATE_KEY: '',
      VAPID_SUBJECT: '',
    });
    expect(env.VAPID_PUBLIC_KEY).toBeUndefined();
  });

  it('refuses half a set', () => {
    expect(errorOf({ DATABASE_URL, REDIS_URL, VAPID_PUBLIC_KEY: publicKey })).toContain(
      'VAPID_PUBLIC_KEY: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are set together',
    );
  });

  it("refuses a public key that is not the private key's pair", () => {
    const other = webPush.generateVAPIDKeys();
    expect(
      errorOf({
        DATABASE_URL,
        REDIS_URL,
        VAPID_PUBLIC_KEY: other.publicKey,
        VAPID_PRIVATE_KEY: privateKey,
        VAPID_SUBJECT,
      }),
    ).toContain('VAPID_PUBLIC_KEY: does not match VAPID_PRIVATE_KEY');
  });

  it('refuses swapped keys and a subject that is neither mailto: nor https, without echoing them', () => {
    const message = errorOf({
      DATABASE_URL,
      REDIS_URL,
      VAPID_PUBLIC_KEY: privateKey,
      VAPID_PRIVATE_KEY: publicKey,
      VAPID_SUBJECT: 'ops@example.com',
    });
    expect(message).toContain('VAPID_PUBLIC_KEY: must be a 65-byte base64url key');
    expect(message).toContain('VAPID_PRIVATE_KEY: must be a 32-byte base64url key');
    expect(message).toContain('VAPID_SUBJECT: must be a mailto: address or an https URL');
    expect(message).not.toContain(privateKey);
  });
});

describe('voice room settings (UL-441)', () => {
  // Dummy values: a LiveKit secret must be at least 32 characters.
  const livekit = {
    LIVEKIT_URL: 'wss://voice.example.com',
    LIVEKIT_API_KEY: 'test-key',
    LIVEKIT_API_SECRET: 'test-only-livekit-secret-of-32-chars',
    LIVEKIT_ROOM_PREFIX: 'staging',
  };

  it('accepts all four unset (voice off) and all four set', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL }).LIVEKIT_URL).toBeUndefined();
    expect(validateEnv({ DATABASE_URL, REDIS_URL, ...livekit })).toMatchObject(livekit);
  });

  it('treats empty values as unset', () => {
    const empty = {
      LIVEKIT_URL: '',
      LIVEKIT_API_KEY: '',
      LIVEKIT_API_SECRET: '',
      LIVEKIT_ROOM_PREFIX: '',
    };
    expect(validateEnv({ DATABASE_URL, REDIS_URL, ...empty }).LIVEKIT_API_KEY).toBeUndefined();
  });

  it.each(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'LIVEKIT_ROOM_PREFIX'] as const)(
    'refuses a partial set without %s, naming it and never a value',
    (missing) => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, ...livekit, [missing]: undefined });
      expect(message).toContain(`${missing}: is required together with`);
      expect(message).not.toContain(livekit.LIVEKIT_API_SECRET);
    },
  );

  it('accepts ws:// for a local server and refuses an http address', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, ...livekit, LIVEKIT_URL: 'ws://localhost:7880' })
        .LIVEKIT_URL,
    ).toBe('ws://localhost:7880');
    expect(
      errorOf({ DATABASE_URL, REDIS_URL, ...livekit, LIVEKIT_URL: 'https://voice.example.com' }),
    ).toContain('LIVEKIT_URL');
  });

  it.each(['Prod', 'prod:', 'pr od', '1prod', 'prod_eu', 'a'.repeat(33)])(
    'refuses the room prefix %j at startup',
    (prefix) => {
      expect(
        errorOf({ DATABASE_URL, REDIS_URL, ...livekit, LIVEKIT_ROOM_PREFIX: prefix }),
      ).toContain('LIVEKIT_ROOM_PREFIX: must be lowercase letters');
    },
  );

  it('accepts a room prefix like prod or eu-staging', () => {
    for (const prefix of ['prod', 'eu-staging', 'dev2']) {
      expect(
        validateEnv({ DATABASE_URL, REDIS_URL, ...livekit, LIVEKIT_ROOM_PREFIX: prefix })
          .LIVEKIT_ROOM_PREFIX,
      ).toBe(prefix);
    }
  });

  it('refuses a secret shorter than LiveKit accepts', () => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, ...livekit, LIVEKIT_API_SECRET: 'short' });
    expect(message).toContain('LIVEKIT_API_SECRET');
    expect(message).not.toContain('short');
  });
});

describe('VOICE_ACCESS_PROTOCOL (UL-767)', () => {
  it('defaults to legacy when unset or empty', () => {
    expect(validateEnv({ DATABASE_URL, REDIS_URL }).VOICE_ACCESS_PROTOCOL).toBe('legacy');
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, VOICE_ACCESS_PROTOCOL: '' }).VOICE_ACCESS_PROTOCOL,
    ).toBe('legacy');
  });

  it('accepts legacy and generation', () => {
    for (const protocol of ['legacy', 'generation'] as const) {
      expect(
        validateEnv({ DATABASE_URL, REDIS_URL, VOICE_ACCESS_PROTOCOL: protocol })
          .VOICE_ACCESS_PROTOCOL,
      ).toBe(protocol);
    }
  });

  it('refuses any other value and never echoes it', () => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, VOICE_ACCESS_PROTOCOL: 'secret-typo' });
    expect(message).toContain('VOICE_ACCESS_PROTOCOL');
    expect(message).not.toContain('secret-typo');
  });
});

describe('validateEnv: object storage (UL-260)', () => {
  const base = { DATABASE_URL, REDIS_URL, ...S3_ENV };

  function storageError(raw: Record<string, unknown>): string {
    try {
      validateRawEnv(raw);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected validateEnv to throw');
  }

  it.each(Object.keys(S3_ENV))('refuses to start without %s', (name) => {
    const rest = Object.fromEntries(Object.entries(S3_ENV).filter(([key]) => key !== name));
    expect(storageError({ DATABASE_URL, REDIS_URL, ...rest })).toContain(name);
    expect(storageError({ DATABASE_URL, REDIS_URL, ...S3_ENV, [name]: '' })).toContain(name);
  });

  it('names every missing S3 variable at once', () => {
    const message = storageError({ DATABASE_URL, REDIS_URL });
    for (const name of Object.keys(S3_ENV)) expect(message).toContain(name);
  });

  it.each([
    ['S3_ENDPOINT', 'ftp://127.0.0.1:58333'],
    ['S3_ENDPOINT', 'http://127.0.0.1:58333/?x=1'],
    ['S3_PUBLIC_ENDPOINT', 'not a url'],
    ['S3_PUBLIC_ENDPOINT', 'https://files.example.test/#frag'],
    ['S3_BUCKET', 'Has_Upper'],
    ['S3_BUCKET', 'ab'],
    ['S3_BUCKET', '-starts-with-dash'],
    ['S3_FORCE_PATH_STYLE', 'yes'],
  ])('rejects %s=%s, naming the variable', (name, value) => {
    expect(storageError({ ...base, [name]: value })).toContain(name);
  });

  it('keeps a path prefix on the public endpoint', () => {
    expect(
      validateRawEnv({ ...base, S3_PUBLIC_ENDPOINT: 'https://app.example.test/s3' })
        .S3_PUBLIC_ENDPOINT,
    ).toBe('https://app.example.test/s3');
  });

  it.each([
    ['true', true],
    ['false', false],
    ['', false],
  ])('parses S3_FORCE_PATH_STYLE %j', (value, expected) => {
    expect(validateRawEnv({ ...base, S3_FORCE_PATH_STYLE: value }).S3_FORCE_PATH_STYLE).toBe(
      expected,
    );
  });

  it('never prints the secret key', () => {
    const secret = 'a-secret-that-must-not-leak';
    const message = storageError({ ...base, S3_SECRET_ACCESS_KEY: secret, S3_BUCKET: 'X' });
    expect(message).not.toContain(secret);
  });
});

describe('FILE_DOWNLOAD_URL_TTL_SECONDS (UL-273)', () => {
  const base = { DATABASE_URL, REDIS_URL };

  it('takes a short lifetime for the e2e stand', () => {
    expect(validateEnv({ ...base, FILE_DOWNLOAD_URL_TTL_SECONDS: '5' })).toMatchObject({
      FILE_DOWNLOAD_URL_TTL_SECONDS: 5,
    });
  });

  it.each(['0', '301', '1.5', 'soon'])('refuses %j', (value) => {
    expect(() => validateEnv({ ...base, FILE_DOWNLOAD_URL_TTL_SECONDS: value })).toThrow(
      /FILE_DOWNLOAD_URL_TTL_SECONDS/,
    );
  });
});

describe('TWO_FACTOR_RECOVERY_DELAY_SECONDS (UL-486)', () => {
  const base = { DATABASE_URL, REDIS_URL };

  it('takes a short delay for a test stand', () => {
    expect(validateEnv({ ...base, TWO_FACTOR_RECOVERY_DELAY_SECONDS: '2' })).toMatchObject({
      TWO_FACTOR_RECOVERY_DELAY_SECONDS: 2,
    });
  });

  it.each(['0', '604801', '1.5', 'soon'])('refuses %j', (value) => {
    expect(() => validateEnv({ ...base, TWO_FACTOR_RECOVERY_DELAY_SECONDS: value })).toThrow(
      /TWO_FACTOR_RECOVERY_DELAY_SECONDS/,
    );
  });
});

describe('trusted proxy settings (UL-476)', () => {
  it('leaves both unset by default and treats empty values as unset', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      API_TRUSTED_PROXIES: '',
      API_TRUSTED_PROXY_HOPS: '',
    });
    expect(env.API_TRUSTED_PROXIES).toBeUndefined();
    expect(env.API_TRUSTED_PROXY_HOPS).toBeUndefined();
  });

  it('accepts addresses, ranges and names, and coerces the hop count', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      API_TRUSTED_PROXIES: 'loopback, uniquelocal,173.245.48.0/20,2400:cb00::/32,10.1.2.3',
      API_TRUSTED_PROXY_HOPS: '3',
    });
    expect(env.API_TRUSTED_PROXY_HOPS).toBe(3);
  });

  it.each([['true'], ['10.0.0.0/33'], ['10.0.0.0/8/1'], ['example.test'], [' , ']])(
    'stops at startup on the list %s',
    (value) => {
      expect(errorOf({ DATABASE_URL, REDIS_URL, API_TRUSTED_PROXIES: value })).toContain(
        'API_TRUSTED_PROXIES',
      );
    },
  );

  it.each([['0'], ['11'], ['1.5'], ['all']])('stops at startup on %s hops', (value) => {
    expect(errorOf({ DATABASE_URL, REDIS_URL, API_TRUSTED_PROXY_HOPS: value })).toContain(
      'API_TRUSTED_PROXY_HOPS',
    );
  });
});

describe('GitHub App (UL-312)', () => {
  // Generated per run: never a real App key.
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const app = {
    GITHUB_APP_ID: '424242',
    GITHUB_APP_PRIVATE_KEY: pair.privateKey,
    GITHUB_APP_WEBHOOK_SECRET: 'unit-webhook-secret-5e18-0123456789abcdef',
  };
  const keyBody = pair.privateKey.split('\n')[1] ?? '';

  it('accepts the three variables and keeps the key as a PEM with real line breaks', () => {
    const env = validateEnv({ DATABASE_URL, REDIS_URL, ...app });
    expect(env.GITHUB_APP_ID).toBe('424242');
    expect(env.GITHUB_APP_PRIVATE_KEY).toBe(pair.privateKey.trim());
    expect(env.GITHUB_APP_WEBHOOK_SECRET).toBe(app.GITHUB_APP_WEBHOOK_SECRET);
  });

  it.each([
    ['\\n escapes on one line', pair.privateKey.trim().replace(/\n/g, '\\n')],
    ['CRLF line breaks', pair.privateKey.replace(/\n/g, '\r\n')],
    ['surrounding space', `\n  ${pair.privateKey}  \n`],
  ])('normalizes a key with %s', (_label, value) => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_PRIVATE_KEY: value })
        .GITHUB_APP_PRIVATE_KEY,
    ).toBe(pair.privateKey.trim());
  });

  it('accepts a PKCS#8 key too, as its PKCS#1 form', () => {
    const pkcs8 = createPrivateKey(pair.privateKey).export({ type: 'pkcs8', format: 'pem' });
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_PRIVATE_KEY: pkcs8 })
        .GITHUB_APP_PRIVATE_KEY,
    ).toBe(pair.privateKey.trim());
  });

  it.each([
    ['double quotes', `"${pair.privateKey.trim().replace(/\n/g, '\\n')}"`],
    ['single quotes', `'${pair.privateKey.trim()}'`],
    [
      'an openssl Bag Attributes header',
      `Bag Attributes\n    friendlyName: dev\n${createPrivateKey(pair.privateKey).export({
        type: 'pkcs8',
        format: 'pem',
      })}`,
    ],
  ])('hands the App the bare PKCS#1 PEM of a key in %s', (_label, value) => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_PRIVATE_KEY: value })
        .GITHUB_APP_PRIVATE_KEY,
    ).toBe(pair.privateKey.trim());
  });

  it.each(['', undefined])('leaves the integration off when none is set (%j)', (value) => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      GITHUB_APP_ID: value,
      GITHUB_APP_PRIVATE_KEY: value,
      GITHUB_APP_WEBHOOK_SECRET: value,
    });
    expect(env.GITHUB_APP_ID).toBeUndefined();
    expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(env.GITHUB_APP_WEBHOOK_SECRET).toBeUndefined();
  });

  it.each(Object.keys(app))('refuses to start without %s when the others are set', (name) => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, ...app, [name]: '' });
    expect(message).toContain(`${name}: is required together with the other GITHUB_APP_*`);
    expect(message).not.toContain(keyBody);
    expect(message).not.toContain(app.GITHUB_APP_WEBHOOK_SECRET);
  });

  describe('client id and secret (UL-313)', () => {
    const connect = {
      GITHUB_APP_CLIENT_ID: 'Iv23unit313',
      GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-313',
    };

    it('are optional: the App starts without them', () => {
      const env = validateEnv({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_CLIENT_ID: '' });
      expect(env.GITHUB_APP_CLIENT_ID).toBeUndefined();
      expect(validateEnv({ DATABASE_URL, REDIS_URL, ...app, ...connect })).toMatchObject(connect);
    });

    it.each([...Object.keys(connect), ...Object.keys(app)])(
      'are refused without %s, naming it and printing no value',
      (name) => {
        const message = errorOf({ DATABASE_URL, REDIS_URL, ...app, ...connect, [name]: '' });
        expect(message).toContain(`${name}: is required to connect GitHub repositories`);
        expect(message).not.toContain(connect.GITHUB_APP_CLIENT_SECRET);
      },
    );
  });

  it.each([
    ['not a key', 'unit-not-a-pem-5e18'],
    ['the public key', pair.publicKey],
    ['a truncated key', pair.privateKey.slice(0, 400)],
    [
      'an EC key',
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }),
    ],
  ])('rejects %s, naming the variable and never echoing the value', (_label, value) => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_PRIVATE_KEY: value });
    expect(message).toContain(
      'GITHUB_APP_PRIVATE_KEY: must be the PEM RSA private key GitHub generated for the App',
    );
    expect(message).not.toContain('PRIVATE KEY-----');
    expect(message).not.toContain('PUBLIC KEY-----');
    expect(message).not.toContain(keyBody);
    expect(message).not.toContain(value);
  });

  it.each(['Iv23unitClientId', '12.5', '-424242'])(
    'rejects GITHUB_APP_ID %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_ID: value });
      expect(message).toContain('GITHUB_APP_ID: must be the numeric App ID');
      expect(message).not.toContain(value);
    },
  );

  it('rejects a short webhook secret without printing it', () => {
    const value = 'unit-short-secret-5e18';
    const message = errorOf({ DATABASE_URL, REDIS_URL, ...app, GITHUB_APP_WEBHOOK_SECRET: value });
    expect(message).toContain('GITHUB_APP_WEBHOOK_SECRET: must be at least 32 characters');
    expect(message).not.toContain(value);
  });
});

describe('Telegram bot (UL-353)', () => {
  // Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
  const TELEGRAM_BOT_TOKEN = `100200:${'env-spec-fake-token'.padEnd(35, 'z')}`;
  const TELEGRAM_WEBHOOK_SECRET = 'env-spec-fake-webhook-secret-0123456789abcdef';

  it('leaves the bot off when both are unset or empty', () => {
    const env = validateEnv({
      DATABASE_URL,
      REDIS_URL,
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_WEBHOOK_SECRET: '',
    });
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.TELEGRAM_WEBHOOK_SECRET).toBeUndefined();
  });

  it('accepts a token with its secret', () => {
    expect(
      validateEnv({ DATABASE_URL, REDIS_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET }),
    ).toMatchObject({ TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET });
  });

  it('refuses a token without a secret, which would accept forged updates', () => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, TELEGRAM_BOT_TOKEN });
    expect(message).toContain('TELEGRAM_WEBHOOK_SECRET: is required together with');
    expect(message).not.toContain(TELEGRAM_BOT_TOKEN);
  });

  it('refuses a secret without a token', () => {
    const message = errorOf({ DATABASE_URL, REDIS_URL, TELEGRAM_WEBHOOK_SECRET });
    expect(message).toContain('TELEGRAM_BOT_TOKEN: is required together with');
    expect(message).not.toContain(TELEGRAM_WEBHOOK_SECRET);
  });

  it.each(['not-a-token-at-all-but-long-enough-xx', '100200:short', 'abc:' + 'x'.repeat(35)])(
    'refuses TELEGRAM_BOT_TOKEN %s, naming the variable but not the value',
    (value) => {
      const message = errorOf({
        DATABASE_URL,
        REDIS_URL,
        TELEGRAM_BOT_TOKEN: value,
        TELEGRAM_WEBHOOK_SECRET,
      });
      expect(message).toContain('TELEGRAM_BOT_TOKEN');
      expect(message).not.toContain(value);
    },
  );

  it.each([
    ['too short for a strong secret', 'shortsecret-0123456789abcdef'],
    ['outside Telegram’s alphabet', 'has spaces and dots. 0123456789abcdef0123'],
    ['longer than Telegram allows', 'a'.repeat(257)],
  ])('refuses a TELEGRAM_WEBHOOK_SECRET %s, without the value', (_name, value) => {
    const message = errorOf({
      DATABASE_URL,
      REDIS_URL,
      TELEGRAM_BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: value,
    });
    expect(message).toContain('TELEGRAM_WEBHOOK_SECRET');
    expect(message).not.toContain(value);
  });
});
