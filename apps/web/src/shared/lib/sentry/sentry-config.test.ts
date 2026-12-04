import { describe, expect, it } from 'vitest';
import {
  baseInitOptions,
  parseSentryConfig,
  readSentryConfig,
  serializeSentryConfig,
} from './sentry-config';

const DSN = 'https://public@errors.example.com/3';

describe('readSentryConfig', () => {
  it('is off without a DSN: local dev, CI, e2e', () => {
    expect(readSentryConfig({})).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: '' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: '   ', SENTRY_ENVIRONMENT: 'staging' })).toBeNull();
  });

  it('is off for a malformed DSN instead of failing later', () => {
    expect(readSentryConfig({ SENTRY_DSN: 'not a url' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'https://errors.example.com/3' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'https://public@errors.example.com/' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'ftp://public@errors.example.com/3' })).toBeNull();
  });

  it('takes the environment and the image version from the runtime environment', () => {
    expect(
      readSentryConfig({
        SENTRY_DSN: ` ${DSN} `,
        SENTRY_ENVIRONMENT: 'staging',
        APP_VERSION: 'sha-abc',
      }),
    ).toEqual({ dsn: DSN, environment: 'staging', release: 'sha-abc' });
  });

  it('defaults to production and no release for an unversioned build', () => {
    expect(readSentryConfig({ SENTRY_DSN: DSN, APP_VERSION: 'dev' })).toEqual({
      dsn: DSN,
      environment: 'production',
    });
  });
});

describe('the <meta> round trip', () => {
  it('parses what the layout serialised', () => {
    const config = { dsn: DSN, environment: 'staging', release: 'v1.2.0' };
    expect(parseSentryConfig(serializeSentryConfig(config))).toEqual(config);
  });

  it('turns the SDK off for a missing or tampered tag', () => {
    expect(parseSentryConfig(undefined)).toBeNull();
    expect(parseSentryConfig('')).toBeNull();
    expect(parseSentryConfig('{')).toBeNull();
    expect(parseSentryConfig('null')).toBeNull();
    expect(parseSentryConfig(JSON.stringify({ dsn: 'nope', environment: 'x' }))).toBeNull();
    expect(parseSentryConfig(JSON.stringify({ dsn: DSN }))).toBeNull();
  });
});

describe('baseInitOptions', () => {
  it('never sends default PII and sets no tracing', () => {
    const options = baseInitOptions({ dsn: DSN, environment: 'production' });
    expect(options.sendDefaultPii).toBe(false);
    expect(options).not.toHaveProperty('tracesSampleRate');
    expect(options).not.toHaveProperty('replaysSessionSampleRate');
  });
});
