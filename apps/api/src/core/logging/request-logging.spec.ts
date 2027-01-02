import { describe, expect, it, vi } from 'vitest';
import {
  completionLogLevel,
  createSerializers,
  isLivenessProbe,
  generateRequestId,
  loggableUrl,
  resolveLogLevel,
  stripSensitiveQueryParams,
} from './request-logging.js';

describe('stripSensitiveQueryParams', () => {
  it('keeps a paramless URL untouched', () => {
    expect(stripSensitiveQueryParams('/api/health')).toBe('/api/health');
  });

  it('removes token and X-Amz params, keeping the rest in order', () => {
    expect(
      stripSensitiveQueryParams(
        '/api/files/1?afterSeq=10&token=invite-secret&X-Amz-Signature=abc&X-Amz-Expires=300&limit=20',
      ),
    ).toBe('/api/files/1?afterSeq=10&limit=20');
  });

  it('drops the question mark when every param is sensitive', () => {
    expect(stripSensitiveQueryParams('/api/invites?token=secret')).toBe('/api/invites');
  });

  it('removes an invitation token a client put in the query (UL-962)', () => {
    expect(stripSensitiveQueryParams('/api/auth/github?inviteToken=secret&next=%2Finvite')).toBe(
      '/api/auth/github?next=%2Finvite',
    );
  });

  it('matches param keys case-insensitively and percent-encoded', () => {
    expect(stripSensitiveQueryParams('/x?TOKEN=a&x-amz-algorithm=b&%74oken=c&keep=1')).toBe(
      '/x?keep=1',
    );
  });

  it('removes the OAuth authorization code of the GitHub callback, keeping the state', () => {
    expect(
      stripSensitiveQueryParams('/api/auth/github/callback?code=gh-auth-code-secret&state=abc'),
    ).toBe('/api/auth/github/callback?state=abc');
    expect(stripSensitiveQueryParams('/api/auth/github/callback?state=abc&CODE=x')).toBe(
      '/api/auth/github/callback?state=abc',
    );
  });

  it('removes the search text of the users list and of the message search', () => {
    expect(
      stripSensitiveQueryParams('/api/admin/users?q=ada%40example.com&sort=name&limit=20'),
    ).toBe('/api/admin/users?sort=name&limit=20');
    expect(
      stripSensitiveQueryParams('/api/workspaces/acme/search/messages?Q=salary&%71=x&from=me'),
    ).toBe('/api/workspaces/acme/search/messages?from=me');
    // The nested forms a query parser would read into `q`.
    expect(stripSensitiveQueryParams('/x?q[0]=a&q%5Ba%5D=b&Q[]=c&seq=1')).toBe('/x?seq=1');
    expect(stripSensitiveQueryParams('/api/admin/workspaces?q=acme&cursor=1')).toBe(
      '/api/admin/workspaces?cursor=1',
    );
    expect(stripSensitiveQueryParams('/x?seq=1&q_marker=2')).toBe('/x?seq=1&q_marker=2');
  });

  it('keeps a param merely containing the word token', () => {
    expect(stripSensitiveQueryParams('/x?csrf_token_marker=1')).toBe('/x?csrf_token_marker=1');
  });

  it('strips a next whose nested query carries a credential', () => {
    expect(
      stripSensitiveQueryParams('/api/auth/github?next=%2Freset-password%3Ftoken%3Dsecret'),
    ).toBe('/api/auth/github');
    expect(
      stripSensitiveQueryParams('/api/auth/github?next=%2Fapi%2Ffiles%2F1%3FX-Amz-Signature%3Dabc'),
    ).toBe('/api/auth/github');
    expect(stripSensitiveQueryParams('/api/auth/github?next=%2Fworkspaces%3Fpage%3D2')).toBe(
      '/api/auth/github?next=%2Fworkspaces%3Fpage%3D2',
    );
  });

  it('strips a next that carries an invite credential, keeps an innocent one', () => {
    expect(stripSensitiveQueryParams('/api/auth/github?next=%2Finvite%2Fsecret-invite-token')).toBe(
      '/api/auth/github',
    );
    expect(
      stripSensitiveQueryParams(
        '/api/auth/github?next=%2Fchannel-invite%2Fteam%2Fchan%2Fsecret-invite-id',
      ),
    ).toBe('/api/auth/github');
    // A browser resolves dot segments before navigating, so `/workspaces/../invite/<token>`
    // is the same invite credential as `/invite/<token>` and must be stripped too.
    expect(
      stripSensitiveQueryParams('/api/auth/github?next=%2Fworkspaces%2F..%2Finvite%2Fsecret'),
    ).toBe('/api/auth/github');
    expect(
      stripSensitiveQueryParams('/api/auth/github?next=%2Fworkspaces%2F%2e%2e%2Finvite%2Fsecret'),
    ).toBe('/api/auth/github');
    // The raw value is what reaches the log: dot segments must not hide a credential there,
    // even when the browser-normalized destination itself is innocent.
    expect(
      stripSensitiveQueryParams('/api/auth/github?next=%2Finvite%2Fsecret%2F..%2F..%2Fworkspaces'),
    ).toBe('/api/auth/github');
    expect(
      stripSensitiveQueryParams(
        '/api/auth/github?next=%2Fapi%2Finvites%2Fsecret%2F..%2F..%2Ffiles',
      ),
    ).toBe('/api/auth/github');
    // The api-invite route itself is an in-app path too, and its path segment is the credential.
    expect(stripSensitiveQueryParams('/api/auth/github?next=%2Fapi%2Finvites%2Fsecret')).toBe(
      '/api/auth/github',
    );
    // Ordinary return addresses are not credentials and stay in the log for debugging.
    expect(stripSensitiveQueryParams('/api/auth/github?next=%2Fworkspaces')).toBe(
      '/api/auth/github?next=%2Fworkspaces',
    );
  });

  it('drops the whole query of the GitHub connect returns (UL-313)', () => {
    const query = 'code=c313&state=s313&installation_id=7&setup_action=install';
    for (const path of ['callback', 'installed', 'Callback/']) {
      expect(stripSensitiveQueryParams(`/api/github/connect/${path}?${query}`)).toBe(
        `/api/github/connect/${path}`,
      );
    }
    expect(loggableUrl(`https://app.example/api/github/connect/callback?${query}`)).toBe(
      '/api/github/connect/callback',
    );
    expect(stripSensitiveQueryParams('/api/github/connections?page=2')).toBe(
      '/api/github/connections?page=2',
    );
  });
});

describe('loggableUrl', () => {
  it.each([
    ['/api/invites/secret-invite-token', '/api/invites/[redacted]'],
    ['/api/invites/secret-invite-token/accept', '/api/invites/[redacted]/accept'],
    ['/api/invites/secret-invite-token?page=2', '/api/invites/[redacted]?page=2'],
    ['/api/Invites/secret-invite-token/', '/api/Invites/[redacted]/'],
    // Express hands a sub-router the URL without its mount path.
    ['/invites/secret-invite-token', '/invites/[redacted]'],
    // An absolute-form request target: Express routes it by its path all the same.
    ['http://api.example/api/invites/secret-invite-token/accept', '/api/invites/[redacted]/accept'],
    ['HTTPS://api.example:8443/api/invites/secret-invite-token?a=1', '/api/invites/[redacted]?a=1'],
    // A token that merely starts with a route name is still a token.
    ['/api/invites/accepted-secret-token', '/api/invites/[redacted]'],
    ['/api/invites/previewsecret/accept', '/api/invites/[redacted]/accept'],
  ])('replaces the invite token of %s', (url, expected) => {
    expect(loggableUrl(url)).toBe(expected);
  });

  it('removes credential query params next to a redacted path', () => {
    expect(loggableUrl('/api/invites/secret-invite-token?token=secret&keep=1')).toBe(
      '/api/invites/[redacted]?keep=1',
    );
  });

  it.each([
    '/api/health',
    '/api/invites',
    '/api/workspaces/acme/invites',
    '/api/workspaces/acme/invites/0193a5e0-0000-7000-8000-000000000001',
    '/api/workspaces/invites/members',
    // UL-477: the token is in the body of these two, so their path is safe to log.
    '/api/invites/preview',
    '/api/invites/accept',
    '/api/invites/accept?locale=ru',
    '/api/auth/github?next=%2Finvite',
  ])('keeps %s as sent', (url) => {
    expect(loggableUrl(url)).toBe(url);
  });

  it('strips a next carrying the api invite route, whose path segment is the credential', () => {
    expect(loggableUrl('/api/files?next=/api/invites/not-a-path')).toBe('/api/files');
  });
});

describe('generateRequestId', () => {
  function responseMock() {
    return { setHeader: vi.fn() };
  }

  it('echoes a well-formed incoming id back and sets the response header', () => {
    const response = responseMock();
    const id = generateRequestId({ headers: { 'x-request-id': 'abc12345-xyz' } }, response);
    expect(id).toBe('abc12345-xyz');
    expect(response.setHeader).toHaveBeenCalledWith('x-request-id', 'abc12345-xyz');
  });

  it.each([
    ['too short', 'abc'],
    ['whitespace inside', 'abc 12345678'],
    ['newline injection', 'abc12345\ninjected'],
    ['overlong', 'a'.repeat(129)],
    ['an array value', undefined],
  ])('generates a fresh uuid when the incoming id is %s', (_label, incoming) => {
    const response = responseMock();
    const id = generateRequestId({ headers: { 'x-request-id': incoming } }, response);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(response.setHeader).toHaveBeenCalledWith('x-request-id', id);
  });

  it('generates a uuid without any incoming header', () => {
    const response = responseMock();
    const id = generateRequestId({}, response);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('resolveLogLevel', () => {
  it('uses the configured level', () => {
    expect(resolveLogLevel('debug', 'production')).toBe('debug');
    expect(resolveLogLevel('info', 'test')).toBe('info');
  });

  // `API_LOG_LEVEL=` is how .env.example and compose.prod.yml spell "use the default".
  it.each([undefined, ''] as const)('falls back to info when the level is %o', (configured) => {
    expect(resolveLogLevel(configured, 'production')).toBe('info');
    expect(resolveLogLevel(configured, 'development')).toBe('info');
  });

  it.each([undefined, ''] as const)('stays silent in tests when the level is %o', (configured) => {
    expect(resolveLogLevel(configured, 'test')).toBe('silent');
  });
});

describe('isLivenessProbe', () => {
  it.each([
    { method: 'GET', url: '/api/health' },
    { method: 'GET', url: '/api/health?x=1' },
    { method: 'GET', url: '/health', originalUrl: '/api/health' },
  ])('skips the completion line of %o', (request) => {
    expect(isLivenessProbe(request)).toBe(true);
  });

  it.each([
    { method: 'GET', url: '/api/health/ready' },
    { method: 'POST', url: '/api/health' },
    { method: 'GET', url: '/api/healthz' },
    { method: 'GET', url: '/api/workspaces' },
    {},
  ])('keeps the completion line of %o', (request) => {
    expect(isLivenessProbe(request)).toBe(false);
  });
});

describe('completionLogLevel', () => {
  it.each([200, 201, 304, 400, 401, 404, 429])('logs a %i response at info', (statusCode) => {
    expect(completionLogLevel({}, { statusCode })).toBe('info');
  });

  it.each([500, 503])('logs a %i response at error', (statusCode) => {
    expect(completionLogLevel({}, { statusCode })).toBe('error');
  });

  it('logs a response stream error at error whatever its status', () => {
    expect(completionLogLevel({}, { statusCode: 200 }, new Error('aborted'))).toBe('error');
  });
});

describe('createSerializers', () => {
  const serializers = createSerializers('api-1');

  it('keeps requestId, method, stripped url and instanceId, no headers or body', () => {
    const serialized = serializers.req({
      id: 'req-12345678',
      method: 'GET',
      url: '/api/files?token=secret&page=2',
      // fields a default serializer would leak; they must not survive
      headers: { cookie: 'refresh=secret', authorization: 'Bearer secret' },
      body: { password: 'secret' },
    } as never);
    expect(serialized).toEqual({
      requestId: 'req-12345678',
      method: 'GET',
      url: '/api/files?page=2',
      instanceId: 'api-1',
    });
  });

  it('never writes the invite token of the path', () => {
    const serialized = serializers.req({
      id: 'req-12345678',
      method: 'POST',
      url: '/api/invites/secret-invite-token/accept',
    });
    expect(JSON.stringify(serialized)).not.toContain('secret-invite-token');
    expect(serialized.url).toBe('/api/invites/[redacted]/accept');
  });

  it('logs the URL the client sent, not the one Express rewrote for a sub-router', () => {
    expect(
      serializers.req({ id: 'req-12345678', method: 'GET', url: '/nope', originalUrl: '/api/nope' })
        .url,
    ).toBe('/api/nope');
  });

  it('adds userId only when the guard authenticated the request', () => {
    expect(
      serializers.req({ id: 'r-12345678', method: 'GET', url: '/', user: { id: 'user-1' } }),
    ).toMatchObject({ userId: 'user-1' });
    expect(serializers.req({ id: 'r-12345678', method: 'GET', url: '/' })).not.toHaveProperty(
      'userId',
    );
  });

  it('keeps only the status code of the response, never set-cookie headers', () => {
    expect(serializers.res({ statusCode: 200 })).toEqual({ statusCode: 200 });
  });
});
