import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubClient, GithubUpstreamError } from './github.client.js';

const CLIENT_ID = 'Iv1.0123456789abcdef';
const CLIENT_SECRET = 'test-only-github-oauth-secret';

function client(env: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    GITHUB_OAUTH_CLIENT_ID: CLIENT_ID,
    GITHUB_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    APP_PUBLIC_URL: undefined,
    ...env,
  };
  const config = { get: (key: string) => values[key] };
  return new GithubClient(config as never);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockFetch(handler: (input: unknown, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn((input: unknown, init?: RequestInit) =>
    Promise.resolve(handler(input, init)),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GithubClient configuration', () => {
  it('is configured only with both variables', () => {
    expect(client().isConfigured()).toBe(true);
    expect(client({ GITHUB_OAUTH_CLIENT_ID: undefined }).isConfigured()).toBe(false);
    expect(client({ GITHUB_OAUTH_CLIENT_SECRET: undefined }).isConfigured()).toBe(false);
  });

  it('treats the empty strings compose passes for unset credentials as not configured', () => {
    expect(
      client({ GITHUB_OAUTH_CLIENT_ID: '', GITHUB_OAUTH_CLIENT_SECRET: '' }).isConfigured(),
    ).toBe(false);
    expect(client({ GITHUB_OAUTH_CLIENT_SECRET: '   ' }).isConfigured()).toBe(false);
  });

  it('derives the callback address from the web app origin', () => {
    expect(client().callbackUrl()).toBe('http://localhost:3000/api/auth/github/callback');
    expect(client({ APP_PUBLIC_URL: 'https://app.example.com/' }).callbackUrl()).toBe(
      'https://app.example.com/api/auth/github/callback',
    );
  });
});

describe('GithubClient.authorizeUrl', () => {
  it('carries the scope, state, callback and the S256 challenge', () => {
    const url = new URL(client().authorizeUrl('the-state', 'the-challenge'));

    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/auth/github/callback',
    );
    expect(url.searchParams.get('scope')).toBe('read:user user:email');
    expect(url.searchParams.get('state')).toBe('the-state');
    expect(url.searchParams.get('code_challenge')).toBe('the-challenge');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    // The secret is for the exchange only, never for the browser's address.
    expect(url.searchParams.get('client_secret')).toBeNull();
    // Sign-in starts straight with the current GitHub account; only linking asks for the picker.
    expect(url.searchParams.get('prompt')).toBeNull();
  });

  it('adds the account picker only when a flow asks for it', () => {
    const url = new URL(
      client({ GITHUB_OAUTH_NATIVE_REDIRECT_URI: 'app.example:/oauth/github' }).authorizeUrl(
        'the-state',
        'the-challenge',
        'native',
        { prompt: 'select_account' },
      ),
    );

    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('state')).toBe('the-state');
  });
});

describe('GithubClient.exchangeCode', () => {
  it('posts the code with the verifier and returns the access token', async () => {
    const fetchMock = mockFetch(() => jsonResponse({ access_token: 'gho_token' }));

    await expect(client().exchangeCode('the-code', 'the-verifier')).resolves.toBe('gho_token');

    const [input, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(input).toBe('https://github.com/login/oauth/access_token');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(body).toEqual({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code: 'the-code',
      redirect_uri: 'http://localhost:3000/api/auth/github/callback',
      code_verifier: 'the-verifier',
    });
  });

  it('refuses an error payload even on HTTP 200', async () => {
    mockFetch(() =>
      jsonResponse({
        error: 'bad_verification_code',
        error_description: 'The code passed is incorrect',
      }),
    );

    await expect(client().exchangeCode('bad', 'verifier')).rejects.toBeInstanceOf(
      GithubUpstreamError,
    );
  });

  it.each([
    ['a non-200 answer', jsonResponse({}, 500)],
    ['a shaped-less payload', jsonResponse({ unexpected: true })],
  ])('refuses %s', async (_name, response) => {
    mockFetch(() => response);
    await expect(client().exchangeCode('c', 'v')).rejects.toBeInstanceOf(GithubUpstreamError);
  });

  it('refuses a network failure', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('socket hang up')));
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().exchangeCode('c', 'v')).rejects.toBeInstanceOf(GithubUpstreamError);
  });
});

describe('GithubClient profile reads', () => {
  it('reads the user with a bearer token and a user agent', async () => {
    const fetchMock = mockFetch(() =>
      jsonResponse({ id: 42, login: 'octocat', name: 'The Octocat' }),
    );

    await expect(client().fetchUser('gho_token')).resolves.toEqual({
      id: 42,
      login: 'octocat',
      name: 'The Octocat',
    });

    const [input, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(input).toBe('https://api.github.com/user');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer gho_token');
    expect(headers.get('user-agent')).toBeTruthy();
  });

  it('reads the email rows', async () => {
    mockFetch(() =>
      jsonResponse([
        { email: 'octocat@example.com', primary: true, verified: true, visibility: 'public' },
        { email: 'other@example.com', primary: false, verified: false, visibility: null },
      ]),
    );

    await expect(client().fetchEmails('gho_token')).resolves.toEqual([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'other@example.com', primary: false, verified: false },
    ]);
  });

  it('follows the email pagination until a short page', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      email: `octocat+${String(index)}@example.com`,
      primary: index === 0,
      verified: true,
    }));
    const fetchMock = mockFetch((input) => {
      const url = new URL(String(input));
      if (url.searchParams.get('page') === '2') {
        return jsonResponse([
          { email: 'octocat+last@example.com', primary: false, verified: true },
        ]);
      }
      return jsonResponse(firstPage);
    });

    const emails = await client().fetchEmails('gho_token');

    expect(emails).toHaveLength(101);
    expect(emails.at(-1)?.email).toBe('octocat+last@example.com');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('per_page=100');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('page=2');
  });

  it('refuses a malformed user answer', async () => {
    mockFetch(() => jsonResponse({ login: 'octocat' }));
    await expect(client().fetchUser('t')).rejects.toBeInstanceOf(GithubUpstreamError);
  });

  it('refuses a failed emails answer', async () => {
    mockFetch(() => jsonResponse({ message: 'Bad credentials' }, 401));
    await expect(client().fetchEmails('t')).rejects.toBeInstanceOf(GithubUpstreamError);
  });
});
