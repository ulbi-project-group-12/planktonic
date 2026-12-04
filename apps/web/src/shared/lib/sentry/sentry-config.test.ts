import { describe, expect, it } from 'vitest';
import {
  baseInitOptions,
  parseSentryConfig,
  readSentryConfig,
  scrubBreadcrumb,
  scrubEvent,
  scrubUrl,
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

  it('is off for a DSN the SDK cannot parse, so /monitoring answers 404 and not 500', () => {
    // @sentry/core 11 takes only word characters in the public key.
    expect(readSentryConfig({ SENTRY_DSN: 'https://pub-lic@errors.example.com/3' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'https://pub.lic@errors.example.com/3' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'https://public@errors.example.com/abc' })).toBeNull();
    expect(readSentryConfig({ SENTRY_DSN: 'https://public@errors.example.com/3 x' })).toBeNull();
  });

  it('accepts the DSN forms the SDK accepts: a path prefix, a port, a secret', () => {
    for (const dsn of [
      'https://0123abcdef@errors.example.com/sentry/3',
      'http://public@localhost:8000/12',
      'https://public:secret@errors.example.com/3',
    ]) {
      expect(readSentryConfig({ SENTRY_DSN: dsn })?.dsn).toBe(dsn);
    }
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
  it('collects no personal data and sets no tracing or replay', () => {
    const options = baseInitOptions({ dsn: DSN, environment: 'production' });
    expect(options.dataCollection).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    });
    // SDK 11 treats even tracesSampleRate: 0 as tracing on, so the key must be absent.
    expect(options).not.toHaveProperty('tracesSampleRate');
    expect(options).not.toHaveProperty('replaysSessionSampleRate');
  });
});

describe('scrubUrl', () => {
  it('drops the query and the fragment, where email-link and reset tokens travel', () => {
    expect(scrubUrl('https://app.example.com/reset-password?token=s3cret#x')).toBe(
      'https://app.example.com/reset-password',
    );
    expect(scrubUrl('/login/link#token=s3cret')).toBe('/login/link');
  });

  it('hides the token segment of invite links', () => {
    expect(scrubUrl('https://app.example.com/invite/abc123')).toBe(
      'https://app.example.com/invite/[token]',
    );
    expect(scrubUrl('/channel-invite/acme/0195-ch/0195-inv?x=1')).toBe(
      '/channel-invite/acme/0195-ch/[invite]',
    );
  });

  it('keeps ordinary paths', () => {
    expect(scrubUrl('/workspaces/acme/channels/42')).toBe('/workspaces/acme/channels/42');
  });
});

describe('scrubEvent', () => {
  it('keeps only the scrubbed URL of the request', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        url: 'https://app.example.com/invite/abc?token=1',
        query_string: 'token=1',
        cookies: { session: 'x' },
        headers: { cookie: 'session=x' },
      },
    });
    expect(event.request).toEqual({ url: 'https://app.example.com/invite/[token]' });
  });

  it('scrubs the request path the server SDK copies into contexts.nextjs', () => {
    const event = scrubEvent({
      type: undefined,
      contexts: {
        nextjs: {
          request_path: '/invite/abc123?token=1',
          router_kind: 'App Router',
          route_type: 'render',
        },
      },
    });
    expect(event.contexts?.nextjs).toEqual({
      request_path: '/invite/[token]',
      router_kind: 'App Router',
      route_type: 'render',
    });
  });

  it('leaves an event without the nextjs context alone', () => {
    const event = scrubEvent({ type: undefined, contexts: { os: { name: 'Linux' } } });
    expect(event.contexts).toEqual({ os: { name: 'Linux' } });
  });
});

describe('scrubBreadcrumb', () => {
  it('drops console breadcrumbs', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'secret message text' })).toBeNull();
  });

  it('scrubs navigation and fetch URLs', () => {
    expect(
      scrubBreadcrumb({ category: 'navigation', data: { from: '/invite/abc', to: '/a?b=c' } }),
    ).toEqual({ category: 'navigation', data: { from: '/invite/[token]', to: '/a' } });
    expect(
      scrubBreadcrumb({ category: 'fetch', data: { url: '/api/x?q=1', status_code: 500 } }),
    ).toEqual({ category: 'fetch', data: { url: '/api/x', status_code: 500 } });
  });
});
