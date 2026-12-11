import type { ErrorEvent } from '@sentry/nestjs';
import { describe, expect, it } from 'vitest';
import { errorReportingOptions, scrubEvent, scrubText } from './error-reporting.js';

const DSN = 'https://public@errors.example.test/1';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLXZhbHVl';

describe('errorReportingOptions', () => {
  it('is off without a DSN, with an empty one, and in tests', () => {
    expect(errorReportingOptions({ NODE_ENV: 'production' }, 'api-1')).toBeUndefined();
    expect(errorReportingOptions({ SENTRY_DSN: '  ', NODE_ENV: 'production' }, 'api-1')).toBe(
      undefined,
    );
    expect(errorReportingOptions({ SENTRY_DSN: DSN, NODE_ENV: 'test' }, 'api-1')).toBeUndefined();
  });

  it('files events under the environment and release, tagged with the replica', () => {
    const options = errorReportingOptions(
      {
        SENTRY_DSN: DSN,
        NODE_ENV: 'production',
        SENTRY_ENVIRONMENT: 'staging',
        APP_VERSION: 'v1.2.0',
      },
      'api-1',
    );
    expect(options).toMatchObject({
      dsn: DSN,
      environment: 'staging',
      release: 'v1.2.0',
      serverName: 'api-1',
      initialScope: { tags: { instanceId: 'api-1' } },
      sendClientReports: false,
      maxBreadcrumbs: 0,
    });
  });

  it('falls back to NODE_ENV and leaves the release out when APP_VERSION is unset', () => {
    const options = errorReportingOptions({ SENTRY_DSN: DSN, NODE_ENV: 'production' }, 'api-1');
    expect(options?.environment).toBe('production');
    expect(options).not.toHaveProperty('release');
  });

  it('collects no request data, user data or frame variables, and traces nothing', () => {
    const options = errorReportingOptions({ SENTRY_DSN: DSN }, 'api-1');
    expect(options?.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    });
    // Present at all, even as 0, would switch the SDK's span machinery on.
    expect(options).not.toHaveProperty('tracesSampleRate');
    expect(options).not.toHaveProperty('tracesSampler');
  });

  it('drops the integrations that read console lines, local variables and sessions', () => {
    const options = errorReportingOptions({ SENTRY_DSN: DSN }, 'api-1');
    const names = [
      'Console',
      'LocalVariablesAsync',
      'ProcessSession',
      'Http',
      'OnUncaughtException',
    ];
    const integrations = names.map((name) => ({ name }));
    const filter = options?.integrations as (list: typeof integrations) => typeof integrations;
    expect(filter(integrations).map(({ name }) => name)).toEqual(['Http', 'OnUncaughtException']);
  });
});

describe('scrubEvent', () => {
  it('keeps the method and a credential-free url of the request, nothing else', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        method: 'POST',
        url: 'https://app.example.test/api/invites/secret-invite/accept?token=abc&page=2',
        data: { content: 'private message text' },
        headers: { authorization: `Bearer ${JWT}`, cookie: 'refresh=r1' },
        cookies: { refresh: 'r1' },
        query_string: 'token=abc&page=2',
        env: { REMOTE_ADDR: '203.0.113.9' },
      },
      user: { id: 'user-1', ip_address: '203.0.113.9' },
      breadcrumbs: [{ message: 'console line with text' }],
      extra: { body: 'private message text' },
      contexts: { response: { status_code: 500 } },
    });

    expect(event.request).toEqual({
      method: 'POST',
      url: 'https://app.example.test/api/invites/[redacted]/accept?page=2',
    });
    expect(event).not.toHaveProperty('user');
    expect(event).not.toHaveProperty('breadcrumbs');
    expect(event).not.toHaveProperty('extra');
    expect(event.contexts).not.toHaveProperty('response');
  });

  it('keeps the first line of an exception message, without credentials or frame variables', () => {
    const raw: ErrorEvent = {
      type: undefined,
      message: `token ${JWT} rejected`,
      exception: {
        values: [
          {
            type: 'PrismaClientValidationError',
            value: 'Invalid `prisma.message.create()` invocation:\n  content: "private text"',
            stacktrace: { frames: [{ function: 'save', vars: { content: 'private text' } }] },
          },
          { type: 'Error', value: `Authorization: Bearer ${JWT}` },
        ],
      },
    };
    const event = scrubEvent(raw);

    expect(event.message).toBe('token [redacted] rejected');
    const [prisma, auth] = event.exception?.values ?? [];
    expect(prisma?.value).toBe('Invalid `prisma.message.create()` invocation:');
    expect(prisma?.stacktrace?.frames?.[0]).toEqual({ function: 'save' });
    expect(auth?.value).toBe('Authorization: [redacted]');
  });
});

describe('scrubText', () => {
  it('bounds a long message', () => {
    expect(scrubText('x'.repeat(1000))).toHaveLength(301);
  });

  // UL-312: an env file may carry the GitHub App key on one line with `\n` escapes.
  it.each([
    [
      'one line with escapes',
      '-----BEGIN RSA PRIVATE KEY-----\\nMIIEunit5e18body\\n-----END RSA PRIVATE KEY-----',
    ],
    ['PKCS#8', '-----BEGIN PRIVATE KEY-----\\nMIIEunit5e18body\\n-----END PRIVATE KEY-----'],
    ['cut off', '-----BEGIN RSA PRIVATE KEY-----\\nMIIEunit5e18body'],
  ])('removes a PEM private key (%s)', (_label, key) => {
    const scrubbed = scrubText(`bad key ${key} after`);
    expect(scrubbed).not.toContain('MIIEunit5e18body');
    expect(scrubbed).toContain('bad key [redacted]');
  });
});

it('drops every breadcrumb', () => {
  const options = errorReportingOptions({ SENTRY_DSN: DSN }, 'api-1');
  const breadcrumb = { category: 'http', data: { url: 'https://api.example.test/bot123:x/' } };
  expect(options?.beforeBreadcrumb?.(breadcrumb)).toBeNull();
});
