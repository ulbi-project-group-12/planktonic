import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { GithubCompleteResponseSchema } from '@app/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { RateLimiter } from '../../src/core/rate-limit/rate-limiter.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
import { GithubClient, type GithubEmailRow } from '../../src/modules/auth/github/github.client.js';
import { GithubOAuthConnection } from '../../src/modules/auth/github/github.connection.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GithubOAuthStore } from '../../src/modules/auth/github/github.store.js';
import { LoginAttemptsConnection } from '../../src/modules/auth/login/login-attempts.connection.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';

const GH_USER = { id: 42, login: 'octocat', name: 'The Octocat' };
const VERIFIED_EMAILS: GithubEmailRow[] = [
  { email: 'octocat@example.com', primary: true, verified: true },
];

/** The flow's Redis over a map: single-use and parsing behavior stay real. */
function fakeRedis() {
  const data = new Map<string, string>();
  return {
    set: (key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve('OK');
    },
    getDel: (key: string) => {
      const value = data.get(key) ?? null;
      data.delete(key);
      return Promise.resolve(value);
    },
    data,
  };
}

const client = {
  isConfigured: vi.fn(() => true),
  authorizeUrl: vi.fn((state: string) => `https://github.com/login/oauth/authorize?state=${state}`),
  exchangeCode: vi.fn<(code: string, verifier: string) => Promise<string>>(),
  fetchUser: vi.fn<() => Promise<typeof GH_USER>>(),
  fetchEmails: vi.fn<() => Promise<GithubEmailRow[]>>(),
  callbackUrl: vi.fn(() => 'http://localhost:3000/api/auth/github/callback'),
};

const repository = {
  findLink: vi.fn(),
  findLinkWithUser: vi.fn(),
  findActiveUserByEmail: vi.fn(),
  createUserWithLink: vi.fn(),
  upsertLink: vi.fn(),
  listLinks: vi.fn(),
  deleteLink: vi.fn(),
  findTombstone: vi.fn(),
};

let app: INestApplication | undefined;
let baseUrl: string;
const redis = fakeRedis();

beforeAll(async () => {
  const store = new GithubOAuthStore(redis as never);
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule] })
    .overrideProvider(ConfigService)
    .useValue({
      get: (key: string) =>
        key === 'JWT_ACCESS_SECRET'
          ? 'test-only-access-token-signing-secret'
          : key === 'JWT_REFRESH_SECRET'
            ? 'test-only-refresh-token-signing-secret'
            : undefined,
    })
    .overrideProvider(GithubClient)
    .useValue(client)
    .overrideProvider(GithubOAuthConnection)
    .useValue({
      run: (operation: (store: GithubOAuthStore) => Promise<unknown>) => operation(store),
    })
    .overrideProvider(GithubOAuthRepository)
    .useValue(repository)
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => Promise.resolve({ allowed: true, retryAfterMs: 0 }) })
    .overrideProvider(LoginAttemptsConnection)
    .useValue({})
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(SessionRepository)
    .useValue({ create: vi.fn(() => Promise.resolve(true)) })
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(EmailVerificationRepository)
    .useValue({})
    .overrideProvider(RegisterRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({})
    .compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

beforeEach(() => {
  redis.data.clear();
  client.exchangeCode.mockReset().mockResolvedValue('gho_token');
  client.fetchUser.mockReset().mockResolvedValue(GH_USER);
  client.fetchEmails.mockReset().mockResolvedValue(VERIFIED_EMAILS);
  Object.values(repository).forEach((mock) => (mock as ReturnType<typeof vi.fn>).mockReset());
  repository.findLinkWithUser.mockResolvedValue(null);
  repository.findActiveUserByEmail.mockResolvedValue(null);
  repository.createUserWithLink.mockResolvedValue({ id: 'new-user-id' });
  repository.findTombstone.mockResolvedValue(false);
});

afterAll(async () => {
  await app?.close();
});

/** The api answers redirects; fetch must not follow them so the test sees the target. */
async function get(path: string, cookie?: string) {
  return fetch(`${baseUrl}${path}`, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  });
}

/** Runs the start route and answers what the callback needs: the state and the nonce cookie. */
async function beginFlow(next?: string): Promise<{ state: string; cookie: string }> {
  const response = await get(`/api/auth/github${next ? `?next=${encodeURIComponent(next)}` : ''}`);
  expect(response.status).toBe(302);
  const location = response.headers.get('location') ?? '';
  if (!location.startsWith('https://github.com/')) {
    throw new Error(`expected a GitHub redirect, got ${location}`);
  }
  const state = new URL(location).searchParams.get('state') ?? '';
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  expect(state).toHaveLength(43);
  expect(cookie).toContain(`oauth_github_nonce_${state}=`);
  return { state, cookie };
}

function expectErrorRedirect(response: Response, code: string) {
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(`http://localhost:3000/login/github#error=${code}`);
}

describe('GET /api/auth/github/callback — the ticket tests', () => {
  it('refuses a forged state (substitution)', async () => {
    await beginFlow();
    const response = await get(`/api/auth/github/callback?code=whatever&state=${'A'.repeat(43)}`);
    expectErrorRedirect(response, 'auth.github_state_invalid');
    expect(client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a real state presented from a browser without the nonce cookie', async () => {
    const { state } = await beginFlow();
    const response = await get(`/api/auth/github/callback?code=whatever&state=${state}`);
    expectErrorRedirect(response, 'auth.github_state_invalid');
    expect(client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a state spent once already', async () => {
    const { state, cookie } = await beginFlow();
    await get(`/api/auth/github/callback?code=whatever&state=${state}`, cookie);
    const second = await get(`/api/auth/github/callback?code=whatever&state=${state}`, cookie);
    expectErrorRedirect(second, 'auth.github_state_invalid');
  });

  it('refuses a verified GitHub email matching a locally unverified account', async () => {
    repository.findActiveUserByEmail.mockResolvedValue({ id: 'user-id', emailVerifiedAt: null });
    const { state, cookie } = await beginFlow();

    const response = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expectErrorRedirect(response, 'auth.github_email_unverified');
    expect(repository.upsertLink).not.toHaveBeenCalled();
  });

  it('refuses a GitHub account whose primary email is unverified', async () => {
    client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: false },
    ]);
    const { state, cookie } = await beginFlow();

    const response = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expectErrorRedirect(response, 'auth.github_no_verified_email');
  });
});

describe('the full circle of a new user', () => {
  it('start → callback → complete signs in with a session and the stored next', async () => {
    const { state, cookie } = await beginFlow('/invite/abc');

    const callback = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);
    expect(callback.status).toBe(302);
    const location = callback.headers.get('location') ?? '';
    const ticket = /#ticket=(.{43})$/.exec(location)?.[1];
    expect(ticket).toBeTruthy();
    expect(location.startsWith('http://localhost:3000/login/github#ticket=')).toBe(true);
    // The nonce cookie survives the callback: the completion still proves the browser with it.
    expect(callback.headers.get('set-cookie') ?? '').not.toContain('Max-Age=0');

    const complete = await fetch(`${baseUrl}/api/auth/github/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ ticket }),
    });
    expect(complete.status).toBe(200);
    const body = GithubCompleteResponseSchema.parse(await complete.json());
    expect(body.next).toBe('/invite/abc');
    expect(body.accessToken.length).toBeGreaterThan(20);
    // The ordinary UL-141 session cookie, scoped to the auth routes — and the flow's cookie cleared.
    const setCookies = complete.headers.getSetCookie().join('\n');
    expect(setCookies).toContain('refresh_token=');
    expect(setCookies).toContain('Path=/api/auth');
    expect(setCookies).toContain(`oauth_github_nonce_${state}=`);
    expect(setCookies).toContain('Max-Age=0');

    // Single use: spending the ticket again is a 400.
    const replay = await fetch(`${baseUrl}/api/auth/github/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ ticket }),
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { code: string }).code).toBe('auth.github_ticket_invalid');
  });

  it('refuses the ticket spent in a browser without the nonce cookie — login CSRF', async () => {
    // The attacker finishes their own GitHub authorization and hands the victim the ticket
    // link. The victim's browser auto-spends it — but carries no cookie of the attacker's
    // flow, so there is no session: the ticket alone must never sign anyone in.
    const { state, cookie } = await beginFlow();
    const callback = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);
    const ticket = /#ticket=(.{43})$/.exec(callback.headers.get('location') ?? '')?.[1];
    expect(ticket).toBeTruthy();

    const victim = await fetch(`${baseUrl}/api/auth/github/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });

    expect(victim.status).toBe(400);
    expect(((await victim.json()) as { code: string }).code).toBe('auth.github_ticket_invalid');
  });

  it('creates the account with the verified email', async () => {
    const { state, cookie } = await beginFlow();
    await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);
    expect(repository.createUserWithLink).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'octocat@example.com',
        providerAccountId: '42',
        providerLogin: 'octocat',
      }),
    );
  });
});

describe('GET /api/auth/github when not configured', () => {
  it('redirects to the done page with the unavailable error', async () => {
    client.isConfigured.mockReturnValueOnce(false);
    const response = await get('/api/auth/github');
    expectErrorRedirect(response, 'auth.github_unavailable');
  });
});
