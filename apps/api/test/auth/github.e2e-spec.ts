import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  GithubCompleteResponseSchema,
  GithubNativeCompleteResponseSchema,
  GithubNativeStartResponseSchema,
} from '@app/contracts';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { MailService } from '../../src/core/mail/mail.service.js';
import { RateLimiter } from '../../src/core/rate-limit/rate-limiter.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
import { GithubClient, type GithubEmailRow } from '../../src/modules/auth/github/github.client.js';
import { GithubOAuthConnection } from '../../src/modules/auth/github/github.connection.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GoogleAccountRepository } from '../../src/modules/auth/google/google.repository.js';
import { AppleAccountRepository } from '../../src/modules/auth/apple/apple.repository.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../../src/modules/auth/two-factor/two-factor-recovery.repository.js';
import { PasskeyRepository } from '../../src/modules/auth/passkey/passkey.repository.js';
import { PasswordResetRepository } from '../../src/modules/auth/password-reset/password-reset.repository.js';
import { ReauthRepository } from '../../src/modules/auth/reauth/reauth.repository.js';
import { GithubOAuthStore } from '../../src/modules/auth/github/github.store.js';
import { LoginAttemptsConnection } from '../../src/modules/auth/login/login-attempts.connection.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { SettingsTestingModule } from '../../src/core/settings/settings.testing.js';

const accessSecret = 'test-only-access-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000001';
const sessionId = '019a8f00-0000-7000-8000-000000000002';
/** The account a GitHub sign-in creates: a real uuid, as the access-token verifier requires. */
const newUserId = '019a8f00-0000-7000-8000-000000000003';
const jwt = new JwtService({ secret: accessSecret });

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
  isNativeConfigured: vi.fn(() => true),
  nativeRedirectUri: vi.fn(() => 'app.example:/oauth/github'),
  authorizeUrl: vi.fn((state: string) => `https://github.com/login/oauth/authorize?state=${state}`),
  exchangeCode: vi.fn<(code: string, verifier: string) => Promise<string>>(),
  fetchUser: vi.fn<() => Promise<typeof GH_USER>>(),
  fetchEmails: vi.fn<() => Promise<GithubEmailRow[]>>(),
  callbackUrl: vi.fn(() => 'http://localhost:3000/api/auth/github/callback'),
};

const repository = {
  findLink: vi.fn(),
  findLinkWithUser: vi.fn(),
  findActiveUsersByEmails: vi.fn(),
  findActiveUserById: vi.fn(),
  createUserWithLink: vi.fn(),
  upsertLink: vi.fn(),
  autoLinkIfAbsent: vi.fn(),
  listLinks: vi.fn(),
  deleteLink: vi.fn(),
  findTombstone: vi.fn(),
  findSignInState: vi.fn(),
  findLinkSnapshot: vi.fn(),
};

const findActiveSession = vi.fn();
/** Whether this deployment can send email-link sign-ins: the unlink lock-out rule reads it. */
const mail = { enabled: true, delivers: true };

function signAccess(sub: string = userId): string {
  return jwt.sign({ sub, sid: sessionId }, { algorithm: 'HS256', expiresIn: '15m' });
}

let app: INestApplication | undefined;
let baseUrl: string;
const redis = fakeRedis();

beforeAll(async () => {
  const store = new GithubOAuthStore(redis);
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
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
    .overrideProvider(GoogleAccountRepository)
    .useValue({})
    .overrideProvider(AppleAccountRepository)
    .useValue({})
    .overrideProvider(TwoFactorRepository)
    .useValue({})
    .overrideProvider(TwoFactorRecoveryRepository)
    .useValue({})
    .overrideProvider(ReauthRepository)
    .useValue({})
    .overrideProvider(PasskeyRepository)
    .useValue({})
    .overrideProvider(PasswordResetRepository)
    .useValue({})
    .overrideProvider(MailService)
    .useValue(mail)
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => Promise.resolve({ allowed: true, retryAfterMs: 0 }) })
    .overrideProvider(LoginAttemptsConnection)
    .useValue({})
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(SessionRepository)
    .useValue({
      create: vi.fn(() => Promise.resolve(true)),
      createIfUserActive: vi.fn(() => Promise.resolve(true)),
      createIfExternalAccountCurrent: vi.fn(() => Promise.resolve(true)),
      findActiveByIdWithUser: findActiveSession,
    })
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
  mail.enabled = true;
  mail.delivers = true;
  client.exchangeCode.mockReset().mockResolvedValue('gho_token');
  client.fetchUser.mockReset().mockResolvedValue(GH_USER);
  client.fetchEmails.mockReset().mockResolvedValue(VERIFIED_EMAILS);
  Object.values(repository).forEach((mock) => (mock as ReturnType<typeof vi.fn>).mockReset());
  repository.findLinkWithUser.mockResolvedValue(null);
  repository.findActiveUsersByEmails.mockResolvedValue([]);
  repository.findActiveUserById.mockResolvedValue({ id: newUserId });
  repository.createUserWithLink.mockResolvedValue({
    id: newUserId,
    linkId: '019a8f00-0000-7000-8000-000000000004',
  });
  repository.findTombstone.mockResolvedValue(false);
  repository.findLinkSnapshot.mockResolvedValue({ linkId: null, tombstoneCreatedAt: null });
  // No TOTP: the GitHub proof is the whole sign-in (the 2FA cases are in the int spec).
  repository.findSignInState.mockResolvedValue({ totpEnabled: false });
  repository.autoLinkIfAbsent.mockResolvedValue({
    outcome: 'created',
    row: {
      id: 'link-id',
      userId,
      providerLogin: 'octocat',
      email: 'octocat@example.com',
      createdAt: new Date('2026-12-04T10:00:00.000Z'),
    },
  });
  repository.upsertLink.mockResolvedValue({
    outcome: 'created',
    row: {
      id: 'link-id',
      userId,
      providerLogin: 'octocat',
      email: 'octocat@example.com',
      createdAt: new Date('2026-12-04T10:00:00.000Z'),
    },
  });
  repository.listLinks.mockResolvedValue([]);
  repository.deleteLink.mockResolvedValue('deleted');
  findActiveSession.mockReset().mockResolvedValue({
    id: sessionId,
    userId,
    user: {
      id: userId,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'UTC',
      locale: 'en',
      emailVerifiedAt: new Date(),
      passwordHash: '$argon2id$test',
      deactivatedAt: null,
    },
  });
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
    repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: null },
    ]);
    const { state, cookie } = await beginFlow();

    const response = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expectErrorRedirect(response, 'auth.github_email_unverified');
    expect(repository.upsertLink).not.toHaveBeenCalled();
  });

  it('signs in the local account of a verified non-primary GitHub address', async () => {
    client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'work@example.com', primary: false, verified: true },
    ]);
    repository.findActiveUsersByEmails.mockResolvedValue([
      { id: userId, email: 'work@example.com', emailVerifiedAt: new Date() },
    ]);
    const { state, cookie } = await beginFlow();

    const response = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expect(response.headers.get('location') ?? '').toMatch(/\/login\/github#ticket=.{43}$/);
    expect(repository.findActiveUsersByEmails).toHaveBeenCalledWith([
      'octocat@example.com',
      'work@example.com',
    ]);
    expect(repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('refuses when the GitHub addresses match more than one verified local account', async () => {
    client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'work@example.com', primary: false, verified: true },
    ]);
    repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-a', email: 'octocat@example.com', emailVerifiedAt: new Date() },
      { id: 'user-b', email: 'work@example.com', emailVerifiedAt: new Date() },
    ]);
    const { state, cookie } = await beginFlow();

    const response = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expectErrorRedirect(response, 'auth.github_email_ambiguous');
    expect(repository.createUserWithLink).not.toHaveBeenCalled();
    expect(repository.autoLinkIfAbsent).not.toHaveBeenCalled();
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
    expect(
      location.startsWith('http://localhost:3000/login/github?next=%2Finvite%2Fabc#ticket='),
    ).toBe(true);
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
    // The issued access token really opens a protected route: its session is the one the
    // completion just wrote (the session read is faked by the id the token carries).
    findActiveSession.mockImplementation((sid: string) =>
      Promise.resolve({
        id: sid,
        userId: newUserId,
        user: {
          id: newUserId,
          name: 'The Octocat',
          email: 'octocat@example.com',
          tz: 'UTC',
          locale: 'en',
          emailVerifiedAt: new Date(),
          passwordHash: '!',
          deactivatedAt: null,
        },
      }),
    );
    const linked = await fetch(`${baseUrl}/api/auth/linked-accounts`, {
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(linked.status).toBe(200);
    expect(repository.listLinks).toHaveBeenCalledWith(newUserId);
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
        permit: expect.objectContaining({ email: 'octocat@example.com' }) as unknown,
        providerAccountId: '42',
        providerLogin: 'octocat',
      }),
    );
  });
});

describe('malformed query input', () => {
  it('ignores a repeated next parameter instead of failing the navigation with 500', async () => {
    const response = await get('/api/auth/github?next=%2Fworkspaces&next=%2Fother');

    expect(response.status).toBe(302);
    expect(response.headers.get('location') ?? '').toMatch(/^https:\/\/github\.com\//);
  });

  it('answers a repeated state parameter with the state error redirect, not 500', async () => {
    const state = 'A'.repeat(43);
    const response = await get(`/api/auth/github/callback?code=c&state=${state}&state=${state}`);

    expectErrorRedirect(response, 'auth.github_state_invalid');
  });
});

describe('GET /api/auth/github when not configured', () => {
  it('redirects to the done page with the unavailable error', async () => {
    client.isConfigured.mockReturnValueOnce(false);
    const response = await get('/api/auth/github');
    expectErrorRedirect(response, 'auth.github_unavailable');
  });

  it('keeps a validated invitation return address for the way back to the password form', async () => {
    client.isConfigured.mockReturnValueOnce(false);
    const response = await get(`/api/auth/github?next=${encodeURIComponent('/invite/abc')}`);
    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/login/github?next=%2Finvite%2Fabc#error=auth.github_unavailable',
    );

    client.isConfigured.mockReturnValueOnce(false);
    const foreign = await get(
      `/api/auth/github?next=${encodeURIComponent('https://evil.example')}`,
    );
    expectErrorRedirect(foreign, 'auth.github_unavailable');
  });
});

describe('the linking endpoints', () => {
  async function beginLinkFlow(): Promise<{ state: string; cookie: string }> {
    const response = await fetch(`${baseUrl}/api/auth/github/link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${signAccess()}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { authorizeUrl: string };
    const state = new URL(body.authorizeUrl).searchParams.get('state') ?? '';
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(state).toHaveLength(43);
    expect(cookie).toContain(`oauth_github_nonce_${state}=`);
    return { state, cookie };
  }

  it('start → callback → complete links the confirmed account and clears the nonce', async () => {
    const { state, cookie } = await beginLinkFlow();

    const callback = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);
    expect(callback.status).toBe(302);
    const location = callback.headers.get('location') ?? '';
    expect(location.startsWith('http://localhost:3000/settings/linked-accounts#ticket=')).toBe(
      true,
    );
    const ticket = /#ticket=(.{43})&login=octocat$/.exec(location)?.[1];
    expect(ticket).toBeTruthy();

    const complete = await fetch(`${baseUrl}/api/auth/github/link/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${signAccess()}`,
        cookie,
      },
      body: JSON.stringify({ ticket }),
    });

    expect(complete.status).toBe(200);
    expect(await complete.json()).toEqual({
      provider: 'github',
      login: 'octocat',
      email: 'octocat@example.com',
      linkedAt: '2026-12-04T10:00:00.000Z',
    });
    expect(repository.upsertLink).toHaveBeenCalledWith(
      userId,
      '42',
      'octocat',
      'octocat@example.com',
    );
    const setCookies = complete.headers.getSetCookie().join('\n');
    expect(setCookies).toContain(`oauth_github_nonce_${state}=`);
    expect(setCookies).toContain('Max-Age=0');
  });

  it('lists and unlinks the linked accounts of the authenticated user', async () => {
    repository.listLinks.mockResolvedValue([
      {
        id: 'link-id',
        userId,
        providerLogin: 'octocat',
        email: 'octocat@example.com',
        createdAt: new Date('2026-12-04T10:00:00.000Z'),
      },
    ]);

    const list = await fetch(`${baseUrl}/api/auth/linked-accounts`, {
      headers: { authorization: `Bearer ${signAccess()}` },
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([
      {
        provider: 'github',
        login: 'octocat',
        email: 'octocat@example.com',
        linkedAt: '2026-12-04T10:00:00.000Z',
      },
    ]);

    const unlink = await fetch(`${baseUrl}/api/auth/linked-accounts/github`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess()}` },
    });
    expect(unlink.status).toBe(200);
    expect(repository.deleteLink).toHaveBeenCalledWith(userId, { mailSignInAvailable: true });
  });

  it('refuses with 409 an unlink that would leave a passwordless account no way in', async () => {
    mail.delivers = false;
    repository.deleteLink.mockResolvedValue('locked-out');

    const unlink = await fetch(`${baseUrl}/api/auth/linked-accounts/github`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess()}` },
    });

    expect(unlink.status).toBe(409);
    expect(((await unlink.json()) as { code: string }).code).toBe('auth.github_unlink_locked_out');
    expect(repository.deleteLink).toHaveBeenCalledWith(userId, { mailSignInAvailable: false });
  });

  it('links a GitHub account that has only a noreply address: linking needs no mailbox', async () => {
    client.fetchEmails.mockResolvedValue([
      { email: '42+octocat@users.noreply.github.com', primary: true, verified: true },
    ]);
    const { state, cookie } = await beginLinkFlow();

    const callback = await get(`/api/auth/github/callback?code=c&state=${state}`, cookie);

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location') ?? '').toMatch(
      /^http:\/\/localhost:3000\/settings\/linked-accounts#ticket=.{43}&login=octocat$/,
    );
  });
});

describe('POST /api/auth/github/native/* — the native PKCE flow (UL-495)', () => {
  const verifier = 'n'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const native = { 'x-client': 'ios', 'x-app-version': '1.0.0' };

  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}/api/auth/github/native/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  async function start(): Promise<string> {
    const response = await post('start', { codeChallenge: challenge, codeChallengeMethod: 'S256' });
    expect(response.status).toBe(200);
    const body = GithubNativeStartResponseSchema.parse(await response.json());
    expect(body.redirectUri).toBe('app.example:/oauth/github');
    expect(new URL(body.authorizeUrl).searchParams.get('state')).toBe(body.state);
    return body.state;
  }

  it('returns a session with the refresh token in the body and no cookie', async () => {
    const state = await start();

    const response = await post(
      'complete',
      { code: 'gh-code', state, codeVerifier: verifier },
      native,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    const body = GithubNativeCompleteResponseSchema.parse(await response.json());
    expect(jwt.decode<{ sub: string }>(body.accessToken).sub).toBe(newUserId);
    expect(client.exchangeCode).toHaveBeenCalledWith('gh-code', verifier, 'native');
  });

  it('refuses a plain challenge', async () => {
    const response = await post('start', {
      codeChallenge: challenge,
      codeChallengeMethod: 'plain',
    });
    expect(response.status).toBe(400);
  });

  it('refuses a foreign state', async () => {
    await start();
    const response = await post(
      'complete',
      { code: 'gh-code', state: 'B'.repeat(43), codeVerifier: verifier },
      native,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
    expect(client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a foreign code_verifier', async () => {
    const state = await start();
    const response = await post(
      'complete',
      { code: 'gh-code', state, codeVerifier: 'm'.repeat(64) },
      native,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
    expect(client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a request without a native X-Client, before spending the state', async () => {
    const state = await start();
    const web = await post('complete', { code: 'gh-code', state, codeVerifier: verifier });
    expect(web.status).toBe(400);
    // The state survived: the app can still finish with its proper headers.
    const retried = await post(
      'complete',
      { code: 'gh-code', state, codeVerifier: verifier },
      native,
    );
    expect(retried.status).toBe(200);
  });

  it('answers 503 when the native flow is not configured', async () => {
    client.isNativeConfigured.mockReturnValueOnce(false);
    const response = await post('start', { codeChallenge: challenge, codeChallengeMethod: 'S256' });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'auth.github_unavailable' });
  });
});
