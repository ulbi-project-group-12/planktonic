import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Locale } from '@app/contracts';
import { GithubUpstreamError, type GithubClient } from './github.client.js';
import type { GithubOAuthConnection } from './github.connection.js';
import {
  type AutoLinkOutcome,
  GithubAccountTakenError,
  type GithubOAuthRepository,
  type LinkOutcome,
} from './github.repository.js';
import { deriveName, GithubOAuthService } from './github.service.js';
import { GithubOAuthStore } from './github.store.js';
import type { SessionIssuer } from '../session/session-issuer.js';
import type { TwoFactorService } from '../two-factor/two-factor.service.js';
import { openRegistration } from '../registration-policy.testing.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';

const APP_URL = 'http://localhost:3000';
const NATIVE_REDIRECT = 'app.example:/oauth/github';
const GH_USER = { id: 42, login: 'octocat', name: 'The Octocat' };
const VERIFIED_PRIMARY = [{ email: 'octocat@example.com', primary: true, verified: true }];
const EMPTY_LINK_SNAPSHOT = { linkId: null, tombstoneCreatedAt: null };

/** A real store over a tiny in-memory redis: the parsing and single-use behavior stay live. */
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

interface Harness {
  service: GithubOAuthService;
  redis: ReturnType<typeof fakeRedis>;
  connection: {
    run: (operation: (store: GithubOAuthStore) => Promise<unknown>) => Promise<unknown>;
  };
  client: {
    isConfigured: ReturnType<typeof vi.fn>;
    isNativeConfigured: ReturnType<typeof vi.fn>;
    nativeRedirectUri: ReturnType<typeof vi.fn>;
    authorizeUrl: ReturnType<typeof vi.fn>;
    exchangeCode: ReturnType<typeof vi.fn>;
    fetchUser: ReturnType<typeof vi.fn>;
    fetchEmails: ReturnType<typeof vi.fn>;
    callbackUrl: ReturnType<typeof vi.fn>;
  };
  repository: {
    findLink: ReturnType<typeof vi.fn>;
    findLinkWithUser: ReturnType<typeof vi.fn>;
    findActiveUsersByEmails: ReturnType<typeof vi.fn>;
    findActiveUserById: ReturnType<typeof vi.fn>;
    createUserWithLink: ReturnType<typeof vi.fn>;
    upsertLink: ReturnType<typeof vi.fn>;
    autoLinkIfAbsent: ReturnType<typeof vi.fn>;
    listLinks: ReturnType<typeof vi.fn>;
    deleteLink: ReturnType<typeof vi.fn>;
    findTombstone: ReturnType<typeof vi.fn>;
    findSignInState: ReturnType<typeof vi.fn>;
    findLinkSnapshot: ReturnType<typeof vi.fn>;
  };
  twoFactor: { createExternalLoginChallenge: ReturnType<typeof vi.fn> };
  sessionIssuer: {
    issueIfActive: ReturnType<typeof vi.fn>;
    issueForExternalAccount: ReturnType<typeof vi.fn>;
  };
  mail: { delivers: boolean };
}

function harness(registration = openRegistration()): Harness {
  const redis = fakeRedis();
  const store = new GithubOAuthStore(redis);
  const connection = {
    run: (operation: (store: GithubOAuthStore) => Promise<unknown>) => operation(store),
  };
  const client = {
    isConfigured: vi.fn(() => true),
    isNativeConfigured: vi.fn(() => true),
    nativeRedirectUri: vi.fn((): string | undefined => NATIVE_REDIRECT),
    authorizeUrl: vi.fn(() => 'https://github.com/login/oauth/authorize?x=1'),
    exchangeCode: vi.fn(() => Promise.resolve('gho_token')),
    fetchUser: vi.fn(() => Promise.resolve(GH_USER)),
    fetchEmails: vi.fn(() => Promise.resolve(VERIFIED_PRIMARY)),
    callbackUrl: vi.fn(() => `${APP_URL}/api/auth/github/callback`),
  };
  const repository = {
    findLink: vi.fn(() => Promise.resolve(null)),
    findLinkWithUser: vi.fn(() => Promise.resolve(null)),
    findActiveUsersByEmails: vi.fn(() => Promise.resolve([])),
    findActiveUserById: vi.fn(() => Promise.resolve({ id: 'new-user-id' })),
    createUserWithLink: vi.fn(() => Promise.resolve({ id: 'new-user-id', linkId: 'new-link-id' })),
    upsertLink: vi.fn(() =>
      Promise.resolve({
        outcome: 'created',
        row: {
          id: 'link-id',
          userId: 'user-id',
          providerLogin: 'octocat',
          email: 'octocat@example.com',
          createdAt: new Date('2026-12-04T10:00:00Z'),
        },
      } satisfies LinkOutcome),
    ),
    autoLinkIfAbsent: vi.fn(() =>
      Promise.resolve({
        outcome: 'created',
        row: {
          id: 'link-id',
          userId: 'user-id',
          providerLogin: 'octocat',
          email: 'octocat@example.com',
          createdAt: new Date('2026-12-04T10:00:00Z'),
        },
      } satisfies AutoLinkOutcome),
    ),
    listLinks: vi.fn(() => Promise.resolve([])),
    deleteLink: vi.fn(() => Promise.resolve('deleted')),
    findTombstone: vi.fn(() => Promise.resolve(false)),
    findLinkSnapshot: vi.fn(() => Promise.resolve(EMPTY_LINK_SNAPSHOT)),
    findSignInState: vi.fn((): Promise<{ totpEnabled: boolean } | null> =>
      Promise.resolve({ totpEnabled: false }),
    ),
  };
  const twoFactor = {
    createExternalLoginChallenge: vi.fn(() => Promise.resolve('two-factor-ticket')),
  };
  const issued = {
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    sessionId: 'sid',
  };
  const sessionIssuer = {
    issueIfActive: vi.fn(() => Promise.resolve(issued)),
    issueForExternalAccount: vi.fn(() => Promise.resolve(issued)),
  };
  const config = { get: (key: string) => (key === 'APP_PUBLIC_URL' ? undefined : undefined) };
  const mail = { delivers: true };
  const limiter = { consume: vi.fn(() => Promise.resolve({ allowed: true, retryAfterMs: 0 })) };
  const service = new GithubOAuthService(
    client as unknown as GithubClient,
    connection as unknown as GithubOAuthConnection,
    repository as unknown as GithubOAuthRepository,
    sessionIssuer as unknown as SessionIssuer,
    config as never,
    limiter as never,
    mail as never,
    settingsStub(),
    twoFactor as unknown as TwoFactorService,
    registration,
  );
  return { service, redis, connection, client, repository, twoFactor, sessionIssuer, mail };
}

const LOCALE: Locale = 'en';

/** Rejects with the Nest exception of `status` carrying the contracts' error `code`. */
async function expectApiError(promise: Promise<unknown>, status: number, code: string) {
  const error = (await promise.catch((caught: unknown) => caught)) as {
    getStatus?: () => number;
    getResponse?: () => object;
  };
  expect(error.getStatus?.()).toBe(status);
  expect(error.getResponse?.()).toMatchObject({ code, statusCode: status });
}

/**
 * Drives a whole start so the state record exists, then answers the state and nonce for the
 * callback — the positions a real browser would carry them in.
 */
async function beginLogin(h: Harness, next?: string): Promise<{ state: string; nonce: string }> {
  const start = await h.service.startLogin(next ?? null, LOCALE, '127.0.0.1');
  if (!start) throw new Error('not configured');
  return extractFlow(h, start.nonceCookie);
}

async function beginLink(h: Harness, userId: string): Promise<{ state: string; nonce: string }> {
  const start = await h.service.startLink(userId, LOCALE, '127.0.0.1');
  if (!start) throw new Error('not configured');
  return extractFlow(h, start.nonceCookie);
}

function extractFlow(h: Harness, nonceCookie: string): { state: string; nonce: string } {
  const match = /oauth_github_nonce_([A-Za-z0-9_-]{43})=([^;]+)/.exec(nonceCookie);
  const state = match?.[1];
  const nonce = match?.[2];
  if (!nonce || !state) throw new Error('flow did not start');
  return { state, nonce };
}

/** The cookie header a browser of this flow would send back — the completion's binding proof. */
function cookieFor(flow: { state: string; nonce: string }): string {
  return `oauth_github_nonce_${flow.state}=${flow.nonce}`;
}

describe('startLogin', () => {
  it('stores the flow state and answers the authorize address and nonce cookie', async () => {
    const h = harness();
    const start = await h.service.startLogin('/invite/abc', LOCALE, '127.0.0.1');

    expect(start?.authorizeUrl).toContain('github.com/login/oauth/authorize');
    expect(start?.nonceCookie).toContain('oauth_github_nonce_');
    expect(start?.nonceCookie).toContain('SameSite=Lax');
    const record = [...h.redis.data.entries()].find(([k]) => k.includes(':state:'));
    const data = JSON.parse(record?.[1] ?? '{}') as Record<string, unknown>;
    expect(data.mode).toBe('login');
    expect(data.next).toBe('/invite/abc');
    expect(data.locale).toBe('en');
    expect(data.verifier).toBeTruthy();
    expect(data.nonce).toBeTruthy();
  });

  it('is null when GitHub OAuth is not configured', async () => {
    const h = harness();
    h.client.isConfigured.mockReturnValue(false);
    expect(await h.service.startLogin(null, LOCALE, '127.0.0.1')).toBeNull();
  });
});

describe('handleCallback — the state substitution tests of the ticket', () => {
  it.each([
    ['an unknown state', { code: 'the-code', state: 'A'.repeat(43) }, 'the-nonce'],
    ['a state without a nonce cookie', undefined, undefined],
  ])('refuses %s with auth.github_state_invalid', async (_name, params, nonce) => {
    const h = harness();
    const flow = await beginLogin(h);
    const result = await h.service.handleCallback(
      params ?? { code: 'the-code', state: flow.state },
      params ? nonce : undefined,
    );

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_state_invalid`);
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('rejects a malformed state before using it as a store key or cookie name', async () => {
    const h = harness();
    const originalRun = h.connection.run;
    let reads = 0;
    h.connection.run = (operation: (store: GithubOAuthStore) => Promise<unknown>) => {
      reads += 1;
      return originalRun(operation);
    };

    const result = await h.service.handleCallback({ code: 'c', state: 'bad;state' }, undefined);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_state_invalid`);
    expect(result.cookies).toEqual([]);
    expect(reads).toBe(0);
  });

  it('refuses a state whose nonce cookie does not match (a flow started in another browser)', async () => {
    const h = harness();
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback(
      { code: 'the-code', state: flow.state },
      'a-different-nonce',
    );

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_state_invalid`);
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a state presented twice (single use)', async () => {
    const h = harness();
    const flow = await beginLogin(h);
    await h.service.handleCallback({ code: 'the-code', state: flow.state }, flow.nonce);

    const second = await h.service.handleCallback(
      { code: 'the-code', state: flow.state },
      flow.nonce,
    );

    expect(second.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_state_invalid`);
  });

  it('keeps the nonce cookie when the callback never proved ownership of the state', async () => {
    const h = harness();
    const flow = await beginLogin(h);
    const result = await h.service.handleCallback(
      { code: 'c', state: flow.state },
      'a-foreign-nonce',
    );

    expect(result.cookies).toEqual([]);
  });

  it('clears the nonce cookie on a terminal failure after the nonce proved ownership', async () => {
    const h = harness();
    h.client.exchangeCode.mockRejectedValue(new GithubUpstreamError('nope'));
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.cookies[0]).toContain(`oauth_github_nonce_${flow.state}=`);
    expect(result.cookies[0]).toContain('Max-Age=0');
  });

  it('keeps the nonce cookie on a repeated callback while the first ticket is still live', async () => {
    const h = harness();
    const flow = await beginLogin(h);
    const first = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);
    expect(first.redirectUrl).toContain('#ticket=');

    const repeated = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(repeated.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_state_invalid`);
    expect(repeated.cookies).toEqual([]);
  });

  it('renews the nonce cookie past a successful callback: the completion still needs it', async () => {
    const h = harness();
    const flow = await beginLogin(h);
    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toContain('#ticket=');
    // Set again with a full lifetime, so a callback late in the flow cannot leave a ticket that
    // outlives its browser binding.
    expect(result.cookies).toHaveLength(1);
    expect(result.cookies[0]).toContain(`oauth_github_nonce_${flow.state}=${flow.nonce}`);
    expect(result.cookies[0]).toContain('Max-Age=600');
  });

  it('renews the nonce cookie when a link ticket is issued', async () => {
    const h = harness();
    const flow = await beginLink(h, 'user-id');
    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toContain('#ticket=');
    expect(result.cookies[0]).toContain(`oauth_github_nonce_${flow.state}=${flow.nonce}`);
    expect(result.cookies[0]).toContain('Max-Age=600');
  });

  it('lets two parallel flows of one browser both complete — independent per-state cookies', async () => {
    const h = harness();
    const first = await beginLogin(h);
    const second = await beginLogin(h);

    // Whichever callback lands first, the other flow's binding is untouched: the cookies are
    // keyed on their own states, so nothing overwrote anything.
    const firstResult = await h.service.handleCallback(
      { code: 'c', state: first.state },
      first.nonce,
    );
    const secondResult = await h.service.handleCallback(
      { code: 'c', state: second.state },
      second.nonce,
    );

    expect(firstResult.redirectUrl).toContain('#ticket=');
    expect(secondResult.redirectUrl).toContain('#ticket=');
  });
});

describe('handleCallback — declined authorization', () => {
  it('keeps the validated return address of a legitimate denial, so the invitation survives', async () => {
    const h = harness();
    const flow = await beginLogin(h, '/invite/abc');

    const result = await h.service.handleCallback(
      { error: 'access_denied', state: flow.state },
      flow.nonce,
    );

    expect(result.redirectUrl).toBe(`${APP_URL}/login?next=%2Finvite%2Fabc`);
  });

  it('drops the return address when the denying browser is not the starting one', async () => {
    const h = harness();
    const flow = await beginLogin(h, '/invite/abc');

    const result = await h.service.handleCallback(
      { error: 'access_denied', state: flow.state },
      'a-foreign-nonce',
    );

    expect(result.redirectUrl).toBe(`${APP_URL}/login`);
  });

  it('sends a denied link flow back to the settings screen', async () => {
    const h = harness();
    const flow = await beginLink(h, 'user-id');

    const result = await h.service.handleCallback(
      { error: 'access_denied', state: flow.state },
      flow.nonce,
    );

    expect(result.redirectUrl).toBe(
      `${APP_URL}/settings/linked-accounts#error=auth.github_cancelled`,
    );
  });
});

describe('handleCallback — finish failures and revocation', () => {
  it('redirects auth.github_unavailable when the ticket cannot be saved (dead Redis)', async () => {
    const h = harness();
    const flow = await beginLogin(h);
    // The state read works, then Redis dies before the ticket write: the connection's fail-closed
    // 503 must still end in a redirect — the browser is mid-navigation, a JSON error is a dead end.
    const originalRun = h.connection.run;
    let calls = 0;
    h.connection.run = (operation: (store: GithubOAuthStore) => Promise<unknown>) => {
      calls += 1;
      if (calls === 1) return originalRun(operation);
      return Promise.reject(new HttpException('unavailable', 503));
    };

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_unavailable`);
  });

  it('refuses the sign-in of a GitHub account the user once unlinked', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    h.repository.autoLinkIfAbsent.mockResolvedValue({ outcome: 'tombstoned' });
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_unlinked`);
    expect(h.repository.upsertLink).not.toHaveBeenCalled();
  });

  it('auto-links again once the tombstone is lifted (manual re-link)', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toContain('#ticket=');
  });
});

describe('handleCallback — upstream and email proof', () => {
  it('redirects auth.github_upstream when the exchange or the profile reads fail', async () => {
    const h = harness();
    h.client.exchangeCode.mockRejectedValue(new GithubUpstreamError('nope'));
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_upstream`);
  });

  it('refuses a GitHub account whose primary email is not verified (the ticket test)', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: false },
      { email: 'secondary@example.com', primary: false, verified: true },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_no_verified_email`);
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('uses a verified deliverable address when GitHub primary email is a private noreply', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: '12345+octocat@users.noreply.github.com', primary: true, verified: true },
      { email: 'octocat@example.com', primary: false, verified: true },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.createUserWithLink).toHaveBeenCalledWith(
      expect.objectContaining({
        permit: expect.objectContaining({ email: 'octocat@example.com' }) as unknown,
      }),
    );
  });

  it('refuses a GitHub account whose only verified address is an undeliverable noreply', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: '12345+octocat@users.noreply.github.com', primary: true, verified: true },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(
      `${APP_URL}/login/github#error=auth.github_no_deliverable_email`,
    );
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
    expect(h.repository.findActiveUsersByEmails).not.toHaveBeenCalled();
  });

  it('refuses a verified match against a locally unverified account (the ticket test)', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: null },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_email_unverified`);
    expect(h.repository.autoLinkIfAbsent).not.toHaveBeenCalled();
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('keeps the validated return address on the landing page of a failed sign-in', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: null },
    ]);
    const flow = await beginLogin(h, '/invite/abc');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(
      `${APP_URL}/login/github?next=%2Finvite%2Fabc#error=auth.github_email_unverified`,
    );
  });

  it('returns quietly to /login when the user declines on GitHub', async () => {
    const h = harness();
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback(
      { error: 'access_denied', state: flow.state },
      flow.nonce,
    );

    expect(result.redirectUrl).toBe(`${APP_URL}/login`);
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });
});

describe('handleCallback — the identity matrix', () => {
  it('signs in through a known link', async () => {
    const h = harness();
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link-id',
      userId: 'linked-user',
      providerLogin: 'octocat',
      email: 'octocat@example.com',
      createdAt: new Date(),
      user: { id: 'linked-user', deactivatedAt: null },
    });
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/^http:\/\/localhost:3000\/login\/github#ticket=.{43}$/);
    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('signin-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as {
      userId: string;
      providerAccountId?: string | null;
    };
    expect(data.userId).toBe('linked-user');
    expect(data.providerAccountId).toBe('42');
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('signs in through a known link without requiring a current verified email', async () => {
    const h = harness();
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link-id',
      userId: 'linked-user',
      providerLogin: 'octocat',
      email: 'octocat@example.com',
      createdAt: new Date(),
      user: { id: 'linked-user', deactivatedAt: null },
    });
    h.client.fetchEmails.mockRejectedValue(new GithubUpstreamError('emails are unavailable'));
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.client.fetchEmails).not.toHaveBeenCalled();
  });

  it('refuses a deactivated account even with a known link', async () => {
    const h = harness();
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link-id',
      userId: 'linked-user',
      providerLogin: 'octocat',
      email: 'e@x.com',
      createdAt: new Date(),
      user: { id: 'linked-user', deactivatedAt: new Date() },
    });
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.account_blocked`);
  });

  it('links and signs in when the verified email matches a verified local account', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.autoLinkIfAbsent).toHaveBeenCalledWith(
      'user-id',
      '42',
      'octocat',
      'octocat@example.com',
    );
  });

  it('matches a local account through a verified non-primary GitHub address', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'work@example.com', primary: false, verified: true },
      { email: 'unverified@example.com', primary: false, verified: false },
      { email: '42+octocat@users.noreply.github.com', primary: false, verified: true },
    ]);
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'work-user', email: 'Work@example.com', emailVerifiedAt: new Date() },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    // Only verified deliverable addresses are candidates: no unverified one, no noreply alias.
    expect(h.repository.findActiveUsersByEmails).toHaveBeenCalledWith([
      'octocat@example.com',
      'work@example.com',
    ]);
    expect(h.repository.autoLinkIfAbsent).toHaveBeenCalledWith(
      'work-user',
      '42',
      'octocat',
      'Work@example.com',
    );
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('prefers the verified local match over an unverified one', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'work@example.com', primary: false, verified: true },
    ]);
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'squatter', email: 'octocat@example.com', emailVerifiedAt: null },
      { id: 'owner', email: 'work@example.com', emailVerifiedAt: new Date() },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.autoLinkIfAbsent).toHaveBeenCalledWith(
      'owner',
      '42',
      'octocat',
      'work@example.com',
    );
  });

  it('refuses instead of guessing when the GitHub addresses match several verified accounts', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: true },
      { email: 'work@example.com', primary: false, verified: true },
    ]);
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'personal', email: 'octocat@example.com', emailVerifiedAt: new Date() },
      { id: 'work', email: 'work@example.com', emailVerifiedAt: new Date() },
    ]);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_email_ambiguous`);
    expect(result.cookies).toHaveLength(1);
    expect(h.repository.autoLinkIfAbsent).not.toHaveBeenCalled();
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('signs in without replacing an existing different GitHub link', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    h.repository.autoLinkIfAbsent.mockResolvedValue({ outcome: 'already-linked' });
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.upsertLink).not.toHaveBeenCalled();
  });

  it('creates a new verified account when nothing matches', async () => {
    const h = harness();
    const flow = await beginLogin(h, '/invite/abc');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.createUserWithLink).toHaveBeenCalledWith({
      name: 'The Octocat'.slice(0, 15),
      permit: expect.objectContaining({ email: 'octocat@example.com' }) as unknown,
      locale: 'en',
      providerAccountId: '42',
      providerLogin: 'octocat',
    });
    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('signin-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as { userId: string; next: string };
    expect(data.userId).toBe('new-user-id');
    expect(data.next).toBe('/invite/abc');
  });

  it('redirects account-taken when a concurrent deliberate link wins the account creation race', async () => {
    const h = harness();
    h.repository.createUserWithLink.mockRejectedValue(new GithubAccountTakenError());
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.github_account_taken`);
  });

  it('signs in when a concurrent callback won the same account creation race', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
      ]);
    h.repository.createUserWithLink.mockResolvedValue(null);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    expect(h.repository.autoLinkIfAbsent).toHaveBeenCalledWith(
      'user-id',
      '42',
      'octocat',
      'octocat@example.com',
    );
  });

  it('signs in through the link created by a concurrent callback winner', async () => {
    const h = harness();
    h.repository.createUserWithLink.mockResolvedValue(null);
    h.repository.findLinkWithUser.mockResolvedValueOnce(null).mockResolvedValue({
      id: 'link-id',
      userId: 'winner-id',
      providerLogin: 'octocat',
      email: 'octocat@example.com',
      createdAt: new Date(),
      user: { id: 'winner-id', deactivatedAt: null },
    });
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(/#ticket=.{43}$/);
    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('signin-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as { userId: string };
    expect(data.userId).toBe('winner-id');
  });

  it('refuses account creation when the insert conflicts (a deactivated account holds the address)', async () => {
    const h = harness();
    h.repository.createUserWithLink.mockResolvedValue(null);
    const flow = await beginLogin(h);

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(`${APP_URL}/login/github#error=auth.account_blocked`);
  });
});

describe('handleCallback — link mode', () => {
  it('issues a link ticket and lands on the settings screen', async () => {
    const h = harness();
    const flow = await beginLink(h, 'user-id');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(
      /^http:\/\/localhost:3000\/settings\/linked-accounts#ticket=.{43}&login=octocat$/,
    );
    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('link-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as Record<string, string>;
    expect(data).toEqual({
      userId: 'user-id',
      providerAccountId: '42',
      login: 'octocat',
      email: 'octocat@example.com',
      state: flow.state,
      nonce: flow.nonce,
    });
  });

  it('links a GitHub account whose only verified address is an undeliverable noreply', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: '12345+octocat@users.noreply.github.com', primary: true, verified: true },
    ]);
    const flow = await beginLink(h, 'user-id');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toMatch(
      /^http:\/\/localhost:3000\/settings\/linked-accounts#ticket=.{43}&login=octocat$/,
    );
    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('link-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as Record<string, string>;
    expect(data.email).toBe('12345+octocat@users.noreply.github.com');
    expect(h.repository.findActiveUsersByEmails).not.toHaveBeenCalled();
  });

  it('labels the link with a verified deliverable address when GitHub has one', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: '12345+octocat@users.noreply.github.com', primary: true, verified: true },
      { email: 'octocat@example.com', primary: false, verified: true },
    ]);
    const flow = await beginLink(h, 'user-id');

    await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    const ticketKey = [...h.redis.data.keys()].find((k) => k.includes('link-ticket'));
    const data = JSON.parse(h.redis.data.get(ticketKey!)!) as Record<string, string>;
    expect(data.email).toBe('octocat@example.com');
  });

  it('still refuses a link whose GitHub primary address is unverified', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: false },
    ]);
    const flow = await beginLink(h, 'user-id');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(
      `${APP_URL}/settings/linked-accounts#error=auth.github_no_verified_email`,
    );
  });

  it('refuses a GitHub account already linked to another user', async () => {
    const h = harness();
    h.repository.findLink.mockResolvedValue({
      id: 'l',
      userId: 'someone-else',
      providerLogin: 'octocat',
      email: null,
      createdAt: new Date(),
    });
    const flow = await beginLink(h, 'user-id');

    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);

    expect(result.redirectUrl).toBe(
      `${APP_URL}/settings/linked-accounts#error=auth.github_account_taken`,
    );
  });
});

describe('completeLogin', () => {
  async function signinTicket(
    h: Harness,
  ): Promise<{ ticket: string; flow: { state: string; nonce: string } }> {
    const flow = await beginLogin(h, '/invite/abc');
    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);
    const ticket = /#ticket=(.{43})/.exec(result.redirectUrl)![1]!;
    return { ticket, flow };
  }

  it('spends the ticket into a session and the stored return address', async () => {
    const h = harness();
    const { ticket, flow } = await signinTicket(h);

    const result = await h.service.completeLogin(
      ticket,
      cookieFor(flow),
      'UA',
      LOCALE,
      '127.0.0.1',
    );

    expect(result).toEqual({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      sessionId: 'sid',
      next: '/invite/abc',
      cookieState: flow.state,
    });
    expect(h.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'new-user-id',
      'github',
      { id: 'new-link-id', providerAccountId: '42' },
      'UA',
      'en',
    );
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
    // Without TOTP the GitHub proof alone is the sign-in: no second-factor challenge.
    expect(h.repository.findSignInState).toHaveBeenCalledWith('new-user-id');
    expect(h.twoFactor.createExternalLoginChallenge).not.toHaveBeenCalled();
  });

  it('stops an account with TOTP at the second-factor challenge, with the return address', async () => {
    const h = harness();
    h.repository.findSignInState.mockResolvedValue({ totpEnabled: true });
    const { ticket, flow } = await signinTicket(h);

    const error = (await h.service
      .completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1')
      .catch((caught: unknown) => caught)) as {
      getStatus: () => number;
      getResponse: () => object;
    };

    expect(error.getStatus()).toBe(401);
    expect(error.getResponse()).toEqual({
      statusCode: 401,
      code: 'auth.two_factor_required',
      message: 'Two-factor authentication required',
      error: 'Unauthorized',
      twoFactorTicket: 'two-factor-ticket',
    });
    expect(h.twoFactor.createExternalLoginChallenge).toHaveBeenCalledWith(
      'new-user-id',
      '/invite/abc',
    );
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
    // The sign-in ticket is spent with the challenge: it cannot be replayed into a session.
    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
  });

  it('binds the ticket to the exact link row of a known link and of an automatic link', async () => {
    const known = harness();
    known.repository.findLinkWithUser.mockResolvedValue({
      id: 'known-link-id',
      userId: 'user-id',
      providerLogin: 'octocat',
      email: null,
      createdAt: new Date(),
      user: { id: 'user-id', deactivatedAt: null },
    });
    known.repository.findActiveUserById.mockResolvedValue({ id: 'user-id' });
    const first = await signinTicket(known);
    await known.service.completeLogin(first.ticket, cookieFor(first.flow), 'UA', LOCALE, 'ip');
    expect(known.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'user-id',
      'github',
      { id: 'known-link-id', providerAccountId: '42' },
      'UA',
      'en',
    );

    const auto = harness();
    auto.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    auto.repository.findActiveUserById.mockResolvedValue({ id: 'user-id' });
    const second = await signinTicket(auto);
    await auto.service.completeLogin(second.ticket, cookieFor(second.flow), 'UA', LOCALE, 'ip');
    expect(auto.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'user-id',
      'github',
      { id: 'link-id', providerAccountId: '42' },
      'UA',
      'en',
    );
  });

  it('does not issue a session when the ticket’s GitHub link was revoked after the callback', async () => {
    const h = harness();
    const { ticket, flow } = await signinTicket(h);
    h.sessionIssuer.issueForExternalAccount.mockResolvedValue(null);

    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1'),
      401,
      'auth.unauthorized',
    );
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
  });

  it('uses the verified-email basis when another deliberate GitHub link already exists', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    h.repository.autoLinkIfAbsent.mockResolvedValue({ outcome: 'already-linked' });
    const { ticket, flow } = await signinTicket(h);

    await h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1');

    expect(h.sessionIssuer.issueIfActive).toHaveBeenCalledWith('user-id', 'UA', 'en');
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });

  it('writes no session on the verified-email basis when the owner was deactivated meanwhile', async () => {
    const h = harness();
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'user-id', email: 'octocat@example.com', emailVerifiedAt: new Date() },
    ]);
    h.repository.findActiveUserById.mockResolvedValue({ id: 'user-id' });
    h.repository.autoLinkIfAbsent.mockResolvedValue({ outcome: 'already-linked' });
    h.sessionIssuer.issueIfActive.mockResolvedValue(null);
    const { ticket, flow } = await signinTicket(h);

    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1'),
      401,
      'auth.unauthorized',
    );
  });

  it('does not issue a session when the owner was deactivated after the callback', async () => {
    const h = harness();
    const { ticket, flow } = await signinTicket(h);
    h.repository.findActiveUserById.mockResolvedValue(null);

    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1'),
      401,
      'auth.unauthorized',
    );
    expect(h.repository.findActiveUserById).toHaveBeenCalledWith('new-user-id');
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
  });

  it('is single-use: a spent ticket is invalid', async () => {
    const h = harness();
    const { ticket, flow } = await signinTicket(h);
    await h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1');

    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(flow), 'UA', LOCALE, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
  });

  it('refuses an unknown ticket', async () => {
    const h = harness();
    await expectApiError(
      h.service.completeLogin('A'.repeat(43), undefined, 'UA', LOCALE, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
  });

  it('refuses the ticket in a browser without the flow’s nonce cookie — the login CSRF case', async () => {
    const h = harness();
    const { ticket } = await signinTicket(h);

    // The ticket is real and fresh, but this browser never saw the GitHub redirect: it carries
    // no cookie, or another flow's cookie. Either way there is no session.
    await expectApiError(
      h.service.completeLogin(ticket, undefined, 'UA', LOCALE, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });

  it('refuses the ticket with another flow’s nonce cookie', async () => {
    const h = harness();
    const { ticket } = await signinTicket(h);
    const other = await beginLogin(h);

    await expectApiError(
      h.service.completeLogin(ticket, cookieFor(other), 'UA', LOCALE, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });
});

describe('completeLink and unlinking', () => {
  async function linkTicket(
    h: Harness,
    userId: string,
  ): Promise<{ ticket: string; flow: { state: string; nonce: string } }> {
    const flow = await beginLink(h, userId);
    const result = await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);
    const ticket = /#ticket=(.{43})/.exec(result.redirectUrl)![1]!;
    return { ticket, flow };
  }

  it('links the account of the ticket owner', async () => {
    const h = harness();
    const { ticket, flow } = await linkTicket(h, 'user-id');

    const { account, cookieState } = await h.service.completeLink(
      ticket,
      'user-id',
      cookieFor(flow),
      '127.0.0.1',
    );

    expect(account).toEqual({
      provider: 'github',
      login: 'octocat',
      email: 'octocat@example.com',
      linkedAt: '2026-12-04T10:00:00.000Z',
    });
    expect(cookieState).toBe(flow.state);
    expect(h.repository.upsertLink).toHaveBeenCalledWith(
      'user-id',
      '42',
      'octocat',
      'octocat@example.com',
    );
  });

  it('refuses a ticket presented by another account', async () => {
    const h = harness();
    const { ticket, flow } = await linkTicket(h, 'user-id');

    await expectApiError(
      h.service.completeLink(ticket, 'attacker-id', cookieFor(flow), '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
    expect(h.repository.upsertLink).not.toHaveBeenCalled();
  });

  it('refuses a ticket confirmed from a browser without the flow’s cookie', async () => {
    const h = harness();
    const { ticket } = await linkTicket(h, 'user-id');

    await expectApiError(
      h.service.completeLink(ticket, 'user-id', undefined, '127.0.0.1'),
      400,
      'auth.github_ticket_invalid',
    );
    expect(h.repository.upsertLink).not.toHaveBeenCalled();
  });

  it('answers 409 when the account turned out taken', async () => {
    const h = harness();
    h.repository.upsertLink.mockResolvedValue({ outcome: 'taken' });
    const { ticket, flow } = await linkTicket(h, 'user-id');

    await expectApiError(
      h.service.completeLink(ticket, 'user-id', cookieFor(flow), '127.0.0.1'),
      409,
      'auth.github_account_taken',
    );
  });

  it('answers 401 when the account was deactivated before the write', async () => {
    const h = harness();
    h.repository.upsertLink.mockResolvedValue({ outcome: 'inactive' });
    const { ticket, flow } = await linkTicket(h, 'user-id');

    await expectApiError(
      h.service.completeLink(ticket, 'user-id', cookieFor(flow), '127.0.0.1'),
      401,
      'auth.unauthorized',
    );
  });

  it('unlinks, and 404s when nothing is linked', async () => {
    const h = harness();
    await expect(h.service.unlinkGithub('user-id')).resolves.toBeUndefined();
    expect(h.repository.deleteLink).toHaveBeenCalledWith('user-id', { mailSignInAvailable: true });

    h.repository.deleteLink.mockResolvedValue('not-linked');
    await expectApiError(h.service.unlinkGithub('user-id'), 404, 'auth.account_not_linked');
  });

  it('refuses with 409 an unlink that would lock out a passwordless account without mail', async () => {
    const h = harness();
    h.mail.delivers = false;
    h.repository.deleteLink.mockResolvedValue('locked-out');

    await expectApiError(h.service.unlinkGithub('user-id'), 409, 'auth.github_unlink_locked_out');
    expect(h.repository.deleteLink).toHaveBeenCalledWith('user-id', {
      mailSignInAvailable: false,
    });
  });
});

describe('native sign-in (UL-495)', () => {
  const VERIFIER = 'v'.repeat(43);
  const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

  async function beginNative(h: Harness): Promise<string> {
    const start = await h.service.startNativeLogin(CHALLENGE, LOCALE, '127.0.0.1');
    if (!start) throw new Error('not configured');
    return start.state;
  }

  it('stores the app challenge and answers the native authorization address', async () => {
    const h = harness();
    const start = await h.service.startNativeLogin(CHALLENGE, LOCALE, '127.0.0.1');

    expect(start?.redirectUri).toBe(NATIVE_REDIRECT);
    expect(start?.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.client.authorizeUrl).toHaveBeenCalledWith(start?.state, CHALLENGE, 'native');
    const raw = h.redis.data.get(`oauth:github:native-state:${start?.state ?? ''}`);
    expect(JSON.parse(raw ?? '{}')).toEqual({ challenge: CHALLENGE, locale: 'en' });
  });

  it('asks the registration policy with the invitation of the start, browser and app (UL-962)', async () => {
    const registration = openRegistration();
    const allow = vi.spyOn(registration, 'allow');
    const h = harness(registration);
    const email = 'octocat@example.com';

    const web = await h.service.startLogin(null, LOCALE, '127.0.0.1', undefined, 'web-hash');
    const flow = extractFlow(h, web?.nonceCookie ?? '');
    await h.service.handleCallback({ code: 'c', state: flow.state }, flow.nonce);
    expect(allow).toHaveBeenLastCalledWith({ email, inviteTokenHash: 'web-hash' });

    const app = await h.service.startNativeLogin(
      CHALLENGE,
      LOCALE,
      '127.0.0.1',
      undefined,
      'app-hash',
    );
    await h.service.completeNativeLogin(
      { code: 'c', state: app?.state ?? '', codeVerifier: VERIFIER },
      'App/1.0',
      '127.0.0.1',
      'IOS',
    );
    expect(allow).toHaveBeenLastCalledWith({ email, inviteTokenHash: 'app-hash' });
  });

  it('is null when the native flow is not configured', async () => {
    const h = harness();
    h.client.isNativeConfigured.mockReturnValue(false);
    expect(await h.service.startNativeLogin(CHALLENGE, LOCALE, '127.0.0.1')).toBeNull();
    expect(h.redis.data.size).toBe(0);
  });

  it('signs a native client in through the GitHub link with the app verifier', async () => {
    const h = harness();
    const state = await beginNative(h);

    const session = await h.service.completeNativeLogin(
      { code: 'c', state, codeVerifier: VERIFIER },
      'App/1.0',
      '127.0.0.1',
      'IOS',
    );

    expect(session.refreshToken).toBe('refresh-token');
    expect(h.client.exchangeCode).toHaveBeenCalledWith('c', VERIFIER, 'native');
    expect(h.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'new-user-id',
      'github',
      { id: 'new-link-id', providerAccountId: '42' },
      'App/1.0',
      'en',
      'IOS',
    );
    expect(h.repository.findSignInState).toHaveBeenCalledWith('new-user-id');
    expect(h.twoFactor.createExternalLoginChallenge).not.toHaveBeenCalled();
  });

  it('answers the 401 second-factor challenge of Google and Apple to an account with TOTP', async () => {
    const h = harness();
    h.repository.findSignInState.mockResolvedValue({ totpEnabled: true });
    const state = await beginNative(h);

    const error = (await h.service
      .completeNativeLogin(
        { code: 'c', state, codeVerifier: VERIFIER },
        'App/1.0',
        '127.0.0.1',
        'IOS',
      )
      .catch((caught: unknown) => caught)) as {
      getStatus: () => number;
      getResponse: () => object;
    };

    expect(error.getStatus()).toBe(401);
    expect(error.getResponse()).toEqual({
      statusCode: 401,
      code: 'auth.two_factor_required',
      message: 'Two-factor authentication required',
      error: 'Unauthorized',
      twoFactorTicket: 'two-factor-ticket',
    });
    expect(h.twoFactor.createExternalLoginChallenge).toHaveBeenCalledWith('new-user-id', null);
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
    expect(h.sessionIssuer.issueIfActive).not.toHaveBeenCalled();
  });

  it('refuses a foreign state before the code reaches GitHub', async () => {
    const h = harness();
    await beginNative(h);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state: 'x'.repeat(43), codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      400,
      'auth.github_state_invalid',
    );
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a foreign verifier and spends the state with it', async () => {
    const h = harness();
    const state = await beginNative(h);
    const complete = (codeVerifier: string) =>
      h.service.completeNativeLogin(
        { code: 'c', state, codeVerifier },
        undefined,
        '1.1.1.1',
        'IOS',
      );

    await expectApiError(complete('w'.repeat(43)), 400, 'auth.github_state_invalid');
    // The state is single-use: even the right verifier cannot revive it afterwards.
    await expectApiError(complete(VERIFIER), 400, 'auth.github_state_invalid');
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('does not accept the state of a browser flow', async () => {
    const h = harness();
    const flow = await beginLogin(h);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state: flow.state, codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'ANDROID',
      ),
      400,
      'auth.github_state_invalid',
    );
  });

  it('answers 502 when GitHub refuses the code', async () => {
    const h = harness();
    h.client.exchangeCode.mockRejectedValue(new GithubUpstreamError('nope'));
    const state = await beginNative(h);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state, codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      502,
      'auth.github_upstream',
    );
  });

  it('refuses an identity the browser flow would refuse, with the same code', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: 'octocat@example.com', primary: true, verified: false },
    ]);
    const state = await beginNative(h);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state, codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      403,
      'auth.github_no_verified_email',
    );
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });

  it('answers 403 for a deactivated account', async () => {
    const h = harness();
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link-id',
      userId: 'user-id',
      user: { id: 'user-id', deactivatedAt: new Date() },
    });
    const state = await beginNative(h);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state, codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      403,
      'auth.account_blocked',
    );
  });

  it('answers 503 when the native flow is not configured', async () => {
    const h = harness();
    h.client.isNativeConfigured.mockReturnValue(false);

    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state: 'x'.repeat(43), codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      503,
      'auth.github_unavailable',
    );
  });
});

describe('native linking (UL-776)', () => {
  const VERIFIER = 'v'.repeat(43);
  const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
  const USER_ID = 'the-user-id';

  async function beginNativeLink(h: Harness, userId = USER_ID): Promise<string> {
    const start = await h.service.startNativeLink(userId, CHALLENGE, '127.0.0.1');
    if (!start) throw new Error('not configured');
    return start.state;
  }

  const complete = (
    h: Harness,
    state: string,
    userId = USER_ID,
    codeVerifier = VERIFIER,
  ): Promise<unknown> =>
    h.service.completeNativeLink({ code: 'c', state, codeVerifier }, userId, '127.0.0.1');

  it('stores the challenge, user id and link snapshot, and asks GitHub for the account picker', async () => {
    const h = harness();
    const snapshot = { linkId: 'existing-link', tombstoneCreatedAt: '2026-12-04T09:00:00.000Z' };
    h.repository.findLinkSnapshot.mockResolvedValue(snapshot);
    const start = await h.service.startNativeLink(USER_ID, CHALLENGE, '127.0.0.1');

    expect(start?.redirectUri).toBe(NATIVE_REDIRECT);
    expect(start?.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.repository.findLinkSnapshot).toHaveBeenCalledWith(USER_ID);
    expect(h.client.authorizeUrl).toHaveBeenCalledWith(start?.state, CHALLENGE, 'native', {
      prompt: 'select_account',
    });
    const raw = h.redis.data.get(`oauth:github:native-link-state:${start?.state ?? ''}`);
    expect(JSON.parse(raw ?? '{}')).toEqual({ challenge: CHALLENGE, userId: USER_ID, snapshot });
  });

  it('is null when the native flow is not configured', async () => {
    const h = harness();
    h.client.isNativeConfigured.mockReturnValue(false);
    expect(await h.service.startNativeLink(USER_ID, CHALLENGE, '127.0.0.1')).toBeNull();
    expect(h.redis.data.size).toBe(0);
  });

  it('links the GitHub account to the caller like the web confirmation', async () => {
    const h = harness();
    const snapshot = { linkId: null, tombstoneCreatedAt: '2026-12-04T09:00:00.000Z' };
    h.repository.findLinkSnapshot.mockResolvedValue(snapshot);
    const state = await beginNativeLink(h);

    const linked = await complete(h, state);

    expect(linked).toEqual({
      provider: 'github',
      login: 'octocat',
      email: 'octocat@example.com',
      linkedAt: '2026-12-04T10:00:00.000Z',
    });
    expect(h.client.exchangeCode).toHaveBeenCalledWith('c', VERIFIER, 'native');
    expect(h.repository.upsertLink).toHaveBeenCalledWith(
      USER_ID,
      '42',
      'octocat',
      'octocat@example.com',
      snapshot,
    );
  });

  it('refuses an unknown or spent state before the code reaches GitHub', async () => {
    const h = harness();
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, 'x'.repeat(43)), 400, 'auth.github_state_invalid');
    // The right completion spends the state; a repeat finds nothing.
    await complete(h, state);
    await expectApiError(complete(h, state), 400, 'auth.github_state_invalid');
    expect(h.client.exchangeCode).toHaveBeenCalledTimes(1);
  });

  it('refuses a foreign verifier and spends the state with it', async () => {
    const h = harness();
    const state = await beginNativeLink(h);

    await expectApiError(
      complete(h, state, USER_ID, 'w'.repeat(43)),
      400,
      'auth.github_state_invalid',
    );
    // The state is single-use: even the right verifier cannot revive it afterwards.
    await expectApiError(complete(h, state), 400, 'auth.github_state_invalid');
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses the state of another user, and spends it', async () => {
    const h = harness();
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, state, 'another-user'), 400, 'auth.github_state_invalid');
    await expectApiError(complete(h, state), 400, 'auth.github_state_invalid');
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('does not accept the state of a native sign-in, nor the reverse', async () => {
    const h = harness();
    const linkState = await beginNativeLink(h);
    const signin = await h.service.startNativeLogin(CHALLENGE, LOCALE, '127.0.0.1');
    if (!signin) throw new Error('not configured');

    await expectApiError(complete(h, signin.state), 400, 'auth.github_state_invalid');
    await expectApiError(
      h.service.completeNativeLogin(
        { code: 'c', state: linkState, codeVerifier: VERIFIER },
        undefined,
        '127.0.0.1',
        'IOS',
      ),
      400,
      'auth.github_state_invalid',
    );
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('answers 409 when the GitHub account belongs to another user', async () => {
    const h = harness();
    h.repository.upsertLink.mockResolvedValue({ outcome: 'taken' });
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, state), 409, 'auth.github_account_taken');
  });

  it('answers 401 when the account was deactivated before the write', async () => {
    const h = harness();
    h.repository.upsertLink.mockResolvedValue({ outcome: 'inactive' });
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, state), 401, 'auth.unauthorized');
  });

  it('answers 400 when the link state changed after the flow started', async () => {
    const h = harness();
    h.repository.upsertLink.mockResolvedValue({ outcome: 'changed' });
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, state), 400, 'auth.github_state_invalid');
  });

  it('answers 502 when GitHub refuses the code', async () => {
    const h = harness();
    h.client.exchangeCode.mockRejectedValue(new GithubUpstreamError('nope'));
    const state = await beginNativeLink(h);

    await expectApiError(complete(h, state), 502, 'auth.github_upstream');
    expect(h.repository.upsertLink).not.toHaveBeenCalled();
  });

  it('answers 503 when the native flow is not configured', async () => {
    const h = harness();
    h.client.isNativeConfigured.mockReturnValue(false);

    await expectApiError(complete(h, 'x'.repeat(43)), 503, 'auth.github_unavailable');
  });

  it('refuses an identity without a verified primary, but accepts a noreply one', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValueOnce([
      { email: 'octocat@example.com', primary: true, verified: false },
    ]);
    const refused = await beginNativeLink(h);
    await expectApiError(complete(h, refused), 403, 'auth.github_no_verified_email');

    h.client.fetchEmails.mockResolvedValue([
      { email: '42-octocat@users.noreply.github.com', primary: true, verified: true },
    ]);
    const state = await beginNativeLink(h);
    await complete(h, state);
    expect(h.repository.upsertLink).toHaveBeenCalledWith(
      USER_ID,
      '42',
      'octocat',
      '42-octocat@users.noreply.github.com',
      EMPTY_LINK_SNAPSHOT,
    );
  });

  it('prefers a verified deliverable address over the noreply primary, as the web flow does', async () => {
    const h = harness();
    h.client.fetchEmails.mockResolvedValue([
      { email: '42-octocat@users.noreply.github.com', primary: true, verified: true },
      { email: 'octocat@example.com', primary: false, verified: true },
    ]);
    const state = await beginNativeLink(h);

    await complete(h, state);

    expect(h.repository.upsertLink).toHaveBeenCalledWith(
      USER_ID,
      '42',
      'octocat',
      'octocat@example.com',
      EMPTY_LINK_SNAPSHOT,
    );
  });
});

describe('deriveName', () => {
  it('prefers the profile name within the contract limits', () => {
    expect(deriveName('octocat', 'The Octocat', '42')).toBe('The Octocat');
  });

  it('truncates a long profile name', () => {
    expect(deriveName('octocat', 'A very long display name indeed', '42')).toBe('A very long dis');
  });

  it('never cuts an emoji in half at the length limit', () => {
    // 14 ASCII characters and an emoji are 16 UTF-16 units: a plain slice(0, 15) would keep a
    // lone high surrogate.
    const name = deriveName('octocat', 'abcdefghijklmn\u{1F600}', '42');
    expect(name).toBe('abcdefghijklmn');
    expect(name.isWellFormed()).toBe(true);
    expect(deriveName('octocat', 'abcdefghijklm\u{1F600}', '42')).toBe('abcdefghijklm\u{1F600}');
  });

  it('falls back to the login, then to a synthetic name', () => {
    expect(deriveName('octocat', null, '42')).toBe('octocat');
    expect(deriveName('x', null, '42')).toBe('gh42');
  });
});
