import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GithubOAuthStore } from '../github/github.store.js';
import { openRegistration } from '../registration-policy.testing.js';
import type { AppleIdentity } from './apple-identity-token.verifier.js';
import { decryptAppleToken, encryptAppleToken, sha256Hex } from './apple.secrets.js';
import {
  appleDisplayName,
  appleFallbackName,
  appleFormName,
  AppleSignInService,
  pkceMatches,
} from './apple.service.js';
import type { AppleCodeExchange } from './apple.client.js';

const NONCE = 'n'.repeat(43);
const NONCE_KEY = `oauth:apple:nonce:${sha256Hex(NONCE)}`;
const BUNDLE = 'com.example.ios';
const SERVICES = 'com.example.web';
const REDIRECT = 'https://app.example.com/login';
const MASTER_KEY = Buffer.alloc(32, 3);
const OLD_KEY = Buffer.alloc(32, 4);
// The configured ring: v2 is current while v1 still reads tokens stored before a rotation.
const RING = {
  currentVersion: 'v2',
  keys: new Map([
    ['v2', MASTER_KEY],
    ['v1', OLD_KEY],
  ]),
};
const OLD_RING = { currentVersion: 'v1', keys: new Map([['v1', OLD_KEY]]) };
const IDENTITY: AppleIdentity = {
  sub: '001234.abcdef.1234',
  audience: BUNDLE,
  verifiedEmail: 'ada@example.com',
  privateRelay: false,
  nonce: sha256Hex(NONCE),
};
const REQUEST = {
  identityToken: 'identity-token',
  authorizationCode: 'auth-code',
  name: { givenName: 'Ada', familyName: 'Lovelace' },
};

function harness(env: Record<string, string | undefined> = {}, registration = openRegistration()) {
  const data = new Map<string, string>();
  const store = new GithubOAuthStore({
    set: (key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve('OK');
    },
    getDel: (key: string) => {
      const value = data.get(key) ?? null;
      data.delete(key);
      return Promise.resolve(value);
    },
  });
  const verifier = {
    isConfigured: vi.fn(() => true),
    servicesId: vi.fn((): string | null => SERVICES),
    verify: vi.fn((): Promise<AppleIdentity | null> => Promise.resolve(IDENTITY)),
  };
  const client = {
    exchangeCode: vi.fn((): Promise<AppleCodeExchange> =>
      Promise.resolve({ kind: 'exchanged', refreshToken: 'apple-refresh', sub: IDENTITY.sub }),
    ),
    revoke: vi.fn((): Promise<'revoked' | 'failed'> => Promise.resolve('revoked')),
  };
  const repository = {
    findLinkWithUser: vi.fn((): Promise<unknown> => Promise.resolve(null)),
    findActiveUsersByEmails: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
    createUserWithLink: vi.fn(() => Promise.resolve({ id: 'new-user', linkId: 'new-link' })),
    autoLinkIfAbsent: vi.fn(),
    findSignInState: vi.fn(() => Promise.resolve({ totpEnabled: false })),
    saveRefreshToken: vi.fn<(input: { tokenEncrypted: string }) => Promise<void>>(() =>
      Promise.resolve(),
    ),
    findRefreshTokens: vi.fn(
      (): Promise<{ id: string; clientId: string; tokenEncrypted: string }[]> =>
        Promise.resolve([]),
    ),
    deleteRefreshToken: vi.fn(() => Promise.resolve()),
    hasLink: vi.fn(() => Promise.resolve(false)),
  };
  const issued = { accessToken: 'a', refreshToken: 'r', sessionId: 's' };
  const sessionIssuer = {
    secrets: vi.fn(),
    issueForExternalAccount: vi.fn(() => Promise.resolve(issued)),
    issueIfActive: vi.fn(() => Promise.resolve(issued)),
  };
  const twoFactor = { createExternalLoginChallenge: vi.fn(() => Promise.resolve('t'.repeat(43))) };
  const limiter = { consume: vi.fn(() => Promise.resolve({ allowed: true, retryAfterMs: 0 })) };
  const values: Record<string, string | undefined> = {
    TWO_FACTOR_ENCRYPTION_KEYS: `v2:${MASTER_KEY.toString('base64')},v1:${OLD_KEY.toString('base64')}`,
    APPLE_SIGNIN_WEB_REDIRECT_URI: REDIRECT,
    ...env,
  };
  const service = new AppleSignInService(
    verifier as never,
    client as never,
    { run: (operation: (s: GithubOAuthStore) => Promise<unknown>) => operation(store) } as never,
    repository as never,
    sessionIssuer as never,
    twoFactor as never,
    limiter as never,
    { get: (key: string) => values[key] } as never,
    registration,
  );
  const signIn = (request: Parameters<typeof service.signIn>[0] = REQUEST) =>
    service.signIn(request, 'UA', 'en', '127.0.0.1', 'IOS');
  return {
    service,
    data,
    verifier,
    client,
    repository,
    sessionIssuer,
    twoFactor,
    limiter,
    signIn,
  };
}

async function failure(promise: Promise<unknown>) {
  const error = (await promise.catch((caught: unknown) => caught)) as {
    getStatus: () => number;
    getResponse: () => Record<string, unknown>;
  };
  return { status: error.getStatus(), body: error.getResponse() };
}

describe('AppleSignInService', () => {
  it('hands out a nonce stored under its hash, with the web client and return URL', async () => {
    const h = harness();

    const answer = await h.service.createNonce('127.0.0.1');

    expect(answer).toMatchObject({ webClientId: SERVICES, webRedirectUri: REDIRECT });
    expect(answer.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.data.has(`oauth:apple:nonce:${sha256Hex(answer.nonce)}`)).toBe(true);
    h.verifier.servicesId.mockReturnValue(null);
    expect(await h.service.createNonce('127.0.0.1')).toMatchObject({
      webClientId: null,
      webRedirectUri: null,
    });
  });

  it('creates an account named by the shared name, links it and signs it in', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');

    expect((await h.signIn()).accessToken).toBe('a');

    expect(h.repository.createUserWithLink).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Ada Lovelace',
        permit: expect.objectContaining({ email: 'ada@example.com' }) as unknown,
        providerAccountId: IDENTITY.sub,
        providerLogin: 'ada@example.com',
      }),
    );
    expect(h.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'new-user',
      'apple',
      { id: 'new-link', providerAccountId: IDENTITY.sub },
      'UA',
      'en',
      'IOS',
    );
  });

  it('asks the registration policy with the hash of the invitation (UL-962)', async () => {
    const registration = openRegistration();
    const allow = vi.spyOn(registration, 'allow');
    const h = harness({}, registration);
    h.data.set(NONCE_KEY, '1');

    await h.signIn({ ...REQUEST, inviteTokenHash: 'the-hash' });

    expect(allow).toHaveBeenCalledExactlyOnceWith({
      email: 'ada@example.com',
      inviteTokenHash: 'the-hash',
    });
  });

  it('accepts the web form of the nonce (the value itself) in the token', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.verifier.verify.mockResolvedValue({ ...IDENTITY, audience: SERVICES, nonce: NONCE });

    expect((await h.signIn()).accessToken).toBe('a');
    expect(h.data.has(NONCE_KEY)).toBe(false);
  });

  it('signs in with a private relay address like any verified one', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.verifier.verify.mockResolvedValue({
      ...IDENTITY,
      verifiedEmail: 'x7k2@privaterelay.appleid.com',
      privateRelay: true,
    });

    await h.signIn({ identityToken: 't', authorizationCode: 'c' });

    // No shared name: the relay alias names the account, never the relay domain.
    expect(h.repository.createUserWithLink).toHaveBeenCalledWith(
      expect.objectContaining({
        permit: expect.objectContaining({ email: 'x7k2@privaterelay.appleid.com' }) as unknown,
        name: 'x7k2',
      }),
    );
  });

  it('stores Apple’s refresh token encrypted, for the client the token was issued to', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');

    await h.signIn();

    expect(h.client.exchangeCode).toHaveBeenCalledWith('auth-code', BUNDLE, null);
    const saved = h.repository.saveRefreshToken.mock.calls[0]?.[0] as {
      userId: string;
      clientId: string;
      tokenEncrypted: string;
    };
    expect(saved).toMatchObject({ userId: 'new-user', clientId: BUNDLE });
    expect(saved.tokenEncrypted).not.toContain('apple-refresh');
    expect(saved.tokenEncrypted.startsWith('v2:')).toBe(true);
    expect(decryptAppleToken(saved.tokenEncrypted, RING)).toBe('apple-refresh');
  });

  it('exchanges a web code with the registered return URL', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.verifier.verify.mockResolvedValue({ ...IDENTITY, audience: SERVICES });

    await h.signIn();

    expect(h.client.exchangeCode).toHaveBeenCalledWith('auth-code', SERVICES, REDIRECT);
  });

  it('still signs in when Apple cannot be asked, with nothing stored', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.client.exchangeCode.mockResolvedValue({ kind: 'unavailable', reason: 'HTTP 502' });

    expect((await h.signIn()).accessToken).toBe('a');
    expect(h.repository.saveRefreshToken).not.toHaveBeenCalled();
  });

  it('refuses a code Apple rejects before touching any account', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.client.exchangeCode.mockResolvedValue({ kind: 'rejected' });

    expect(await failure(h.signIn())).toMatchObject({
      status: 401,
      body: { code: 'auth.external_token_invalid' },
    });
    expect(h.repository.findLinkWithUser).not.toHaveBeenCalled();
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('refuses a code from another Apple account than the token', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.client.exchangeCode.mockResolvedValue({
      kind: 'exchanged',
      refreshToken: 'someone-elses',
      sub: '009999.other.0001',
    });

    expect((await failure(h.signIn())).status).toBe(401);
    expect(h.repository.saveRefreshToken).not.toHaveBeenCalled();
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('still signs in when the token cannot be stored', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.repository.saveRefreshToken.mockRejectedValue(new Error('unique violation'));

    expect((await h.signIn()).accessToken).toBe('a');
  });

  it('exchanges the code before the second-factor challenge', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.repository.findSignInState.mockResolvedValue({ totpEnabled: true });

    expect(await failure(h.signIn())).toMatchObject({
      status: 401,
      body: { code: 'auth.two_factor_required', twoFactorTicket: 't'.repeat(43) },
    });
    expect(h.repository.saveRefreshToken).toHaveBeenCalled();
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });

  it('spends the nonce: the same token cannot sign in twice', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');

    await h.signIn();

    expect(await failure(h.signIn())).toMatchObject({
      status: 401,
      body: { code: 'auth.external_token_invalid' },
    });
  });

  it('refuses an invalid token without spending the nonce or calling Apple', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.verifier.verify.mockResolvedValue(null);

    expect((await failure(h.signIn())).status).toBe(401);
    expect(h.data.has(NONCE_KEY)).toBe(true);
    expect(h.client.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a token without an address when no link exists', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.verifier.verify.mockResolvedValue({ ...IDENTITY, verifiedEmail: null });

    expect(await failure(h.signIn())).toMatchObject({
      status: 403,
      body: { code: 'auth.external_no_verified_email' },
    });
    expect(h.repository.saveRefreshToken).not.toHaveBeenCalled();
  });

  it('answers 403 auth.account_blocked for a deactivated linked account (UL-565)', async () => {
    const h = harness();
    h.data.set(NONCE_KEY, '1');
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link',
      userId: 'u',
      user: { id: 'u', deactivatedAt: new Date() },
    });

    expect(await failure(h.signIn())).toMatchObject({
      status: 403,
      body: { code: 'auth.account_blocked' },
    });
  });

  it('is unavailable without a configured client id', async () => {
    const h = harness();
    h.verifier.isConfigured.mockReturnValue(false);
    expect((await failure(h.service.createNonce('127.0.0.1'))).status).toBe(503);
    expect((await failure(h.signIn())).body).toMatchObject({ code: 'auth.external_unavailable' });
  });

  it('answers the contract 429 when the client is over the limit', async () => {
    const h = harness();
    h.limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 1500 });
    expect(await failure(h.signIn())).toMatchObject({
      status: 429,
      body: { code: 'auth.too_many_external_requests', retryAfterSeconds: 2 },
    });
  });

  describe('revokeForUser', () => {
    it('revokes every stored authorization and forgets the revoked ones', async () => {
      const h = harness();
      h.repository.findRefreshTokens.mockResolvedValue([
        { id: 't1', clientId: BUNDLE, tokenEncrypted: encryptAppleToken('r1', RING) },
        { id: 't2', clientId: SERVICES, tokenEncrypted: encryptAppleToken('r2', OLD_RING) },
      ]);
      h.client.revoke.mockResolvedValueOnce('revoked').mockResolvedValueOnce('failed');

      expect(await h.service.revokeForUser('u')).toEqual({
        revoked: 1,
        failed: 1,
        unrecorded: false,
      });

      expect(h.client.revoke).toHaveBeenNthCalledWith(1, 'r1', BUNDLE);
      expect(h.client.revoke).toHaveBeenNthCalledWith(2, 'r2', SERVICES);
      expect(h.repository.deleteRefreshToken).toHaveBeenCalledExactlyOnceWith('t1');
    });

    it('counts an unreadable token or a network error as failed, and keeps its row', async () => {
      const h = harness();
      h.repository.findRefreshTokens.mockResolvedValue([
        { id: 't1', clientId: BUNDLE, tokenEncrypted: 'v1:broken' },
        { id: 't2', clientId: BUNDLE, tokenEncrypted: encryptAppleToken('r2', RING) },
      ]);
      h.client.revoke.mockRejectedValueOnce(new Error('network'));

      expect(await h.service.revokeForUser('u')).toEqual({
        revoked: 0,
        failed: 2,
        unrecorded: false,
      });
      expect(h.repository.deleteRefreshToken).not.toHaveBeenCalled();
    });

    it('does nothing for a user without Apple', async () => {
      const h = harness({ TWO_FACTOR_ENCRYPTION_KEYS: undefined });
      expect(await h.service.revokeForUser('u')).toEqual({
        revoked: 0,
        failed: 0,
        unrecorded: false,
      });
      expect(h.client.revoke).not.toHaveBeenCalled();
    });

    it('reports an Apple link that has no token to revoke', async () => {
      const h = harness();
      h.repository.hasLink.mockResolvedValue(true);
      expect(await h.service.revokeForUser('u')).toEqual({
        revoked: 0,
        failed: 0,
        unrecorded: true,
      });
    });
  });
});

describe('appleFallbackName', () => {
  it('takes the local part of the address only', () => {
    expect(appleFallbackName('x7k2@privaterelay.appleid.com')).toBe('x7k2');
    expect(appleFallbackName('ada.lovelace@example.com')).toBe('ada.lovelace');
    expect(appleFallbackName(null)).toBeNull();
  });
});

describe('appleDisplayName', () => {
  it('joins the parts Apple shared, or gives nothing', () => {
    expect(appleDisplayName({ givenName: 'Ada', familyName: 'Lovelace' })).toBe('Ada Lovelace');
    expect(appleDisplayName({ familyName: 'Lovelace' })).toBe('Lovelace');
    expect(appleDisplayName({})).toBeNull();
    expect(appleDisplayName(undefined)).toBeNull();
  });
});

describe('Sign in with Apple on Android (UL-525)', () => {
  const DEEP_LINK = 'app.example:/oauth/apple';
  const VERIFIER = 'v'.repeat(64);
  const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
  const ANDROID = {
    APP_PUBLIC_URL: 'https://example.com',
    APPLE_SIGNIN_ANDROID_REDIRECT_URI: DEEP_LINK,
  };
  const webIdentity: AppleIdentity = { ...IDENTITY, audience: SERVICES, nonce: NONCE };

  async function started(h: ReturnType<typeof harness>) {
    const answer = await h.service.startAndroid({ codeChallenge: CHALLENGE }, '127.0.0.1');
    const url = new URL(answer.authorizeUrl);
    return { answer, url, nonce: url.searchParams.get('nonce') ?? '' };
  }

  function deepLinkParams(target: string | null) {
    expect(target?.startsWith(`${DEEP_LINK}?`)).toBe(true);
    return new URLSearchParams(target?.slice(DEEP_LINK.length + 1));
  }

  it('starts Apple’s web flow with form_post to the api, a stored nonce and the PKCE state', async () => {
    const h = harness(ANDROID);
    const { answer, url, nonce } = await started(h);

    expect(`${url.origin}${url.pathname}`).toBe('https://appleid.apple.com/auth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: SERVICES,
      redirect_uri: 'https://example.com/api/auth/apple/android-callback',
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'name email',
      state: answer.state,
    });
    expect(h.data.has(`oauth:apple:nonce:${sha256Hex(nonce)}`)).toBe(true);
    expect(JSON.parse(h.data.get(`oauth:apple:android-state:${answer.state}`) ?? '{}')).toEqual({
      codeChallenge: CHALLENGE,
    });
  });

  it('is unavailable without the deep link or the Services ID', async () => {
    expect(
      (await failure(harness().service.startAndroid({ codeChallenge: CHALLENGE }, 'ip'))).status,
    ).toBe(503);
    const noWeb = harness(ANDROID);
    noWeb.verifier.servicesId.mockReturnValue(null);
    expect(
      (await failure(noWeb.service.startAndroid({ codeChallenge: CHALLENGE }, 'ip'))).status,
    ).toBe(503);
    expect(await harness().service.relayAndroid({ state: 'x' })).toBeNull();
  });

  it('relays Apple’s post as a one-time code, then signs in with the verifier and the relay’s return URL', async () => {
    const h = harness(ANDROID);
    const { answer, nonce } = await started(h);
    h.verifier.verify.mockResolvedValue({ ...webIdentity, nonce });

    const target = await h.service.relayAndroid({
      state: answer.state,
      code: 'apple-code',
      id_token: 'apple.id.token',
      user: JSON.stringify({ name: { firstName: ' Ada ', lastName: '' }, email: 'x@y.z' }),
    });
    const params = deepLinkParams(target);
    expect(params.get('state')).toBe(answer.state);
    const code = params.get('code') ?? '';
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Nothing secret in the URL: only the code and the state.
    expect([...params.keys()].sort()).toEqual(['code', 'state']);

    const session = await h.service.completeAndroid(
      { code, codeVerifier: VERIFIER },
      'UA',
      'en',
      '127.0.0.1',
      'ANDROID',
    );

    expect(session.accessToken).toBe('a');
    expect(h.verifier.verify).toHaveBeenCalledWith('apple.id.token');
    expect(h.client.exchangeCode).toHaveBeenCalledWith(
      'apple-code',
      SERVICES,
      'https://example.com/api/auth/apple/android-callback',
    );
    expect(h.repository.createUserWithLink).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Ada' }),
    );
    // The code is spent.
    expect(
      (
        await failure(
          h.service.completeAndroid({ code, codeVerifier: VERIFIER }, 'UA', 'en', 'ip', 'ANDROID'),
        )
      ).body,
    ).toMatchObject({ code: 'auth.external_token_invalid' });
  });

  it('keeps the hash of the invitation from the start to the policy, never the token (UL-962)', async () => {
    const registration = openRegistration();
    const allow = vi.spyOn(registration, 'allow');
    const h = harness(ANDROID, registration);
    const answer = await h.service.startAndroid(
      { codeChallenge: CHALLENGE, inviteToken: 'the-token' },
      'ip',
    );
    const stored = [...h.data.values()].join();
    expect(stored).not.toContain('the-token');
    expect(stored).toContain(sha256Hex('the-token'));
    const nonce = new URL(answer.authorizeUrl).searchParams.get('nonce') ?? '';
    h.verifier.verify.mockResolvedValue({ ...webIdentity, nonce });

    const params = deepLinkParams(
      await h.service.relayAndroid({ state: answer.state, code: 'c', id_token: 't' }),
    );
    const code = params.get('code') ?? '';
    await h.service.completeAndroid({ code, codeVerifier: VERIFIER }, 'UA', 'en', 'ip', 'ANDROID');

    expect(allow).toHaveBeenCalledExactlyOnceWith({
      email: 'ada@example.com',
      inviteTokenHash: sha256Hex('the-token'),
    });
  });

  it('refuses a code presented without its verifier', async () => {
    const h = harness(ANDROID);
    const { answer } = await started(h);
    const params = deepLinkParams(
      await h.service.relayAndroid({ state: answer.state, code: 'c', id_token: 't' }),
    );

    const refused = await failure(
      h.service.completeAndroid(
        { code: params.get('code') ?? '', codeVerifier: 'w'.repeat(64) },
        'UA',
        'en',
        'ip',
        'ANDROID',
      ),
    );

    expect(refused).toMatchObject({ status: 401, body: { code: 'auth.external_token_invalid' } });
    expect(h.verifier.verify).not.toHaveBeenCalled();
  });

  it('sends an unknown state, a cancel and a broken post back to the app as errors', async () => {
    const h = harness(ANDROID);
    expect(
      deepLinkParams(await h.service.relayAndroid({ state: 's'.repeat(43) })).get('error'),
    ).toBe('invalid_state');
    expect(deepLinkParams(await h.service.relayAndroid({})).get('error')).toBe('invalid_state');

    const cancelled = await started(h);
    const cancel = deepLinkParams(
      await h.service.relayAndroid({
        state: cancelled.answer.state,
        error: 'user_cancelled_authorize',
      }),
    );
    expect(Object.fromEntries(cancel)).toEqual({
      error: 'cancelled',
      state: cancelled.answer.state,
    });
    // The state is spent with the cancel.
    expect(
      deepLinkParams(
        await h.service.relayAndroid({ state: cancelled.answer.state, code: 'c', id_token: 't' }),
      ).get('error'),
    ).toBe('invalid_state');

    const broken = await started(h);
    expect(
      deepLinkParams(await h.service.relayAndroid({ state: broken.answer.state, code: 'c' })).get(
        'error',
      ),
    ).toBe('failed');
  });

  it('answers a post that fails the form contract with the deep link, not an error page', async () => {
    const h = harness(ANDROID);
    const flow = await started(h);
    // `state=a&state=b` parses to an array.
    expect(
      deepLinkParams(
        await h.service.relayAndroid({ state: [flow.answer.state, flow.answer.state] }),
      ).get('error'),
    ).toBe('failed');
    expect(deepLinkParams(await h.service.relayAndroid('not a form')).get('error')).toBe('failed');
  });
});

describe('Apple form helpers', () => {
  it('reads the name from Apple’s user field and nothing from garbage', () => {
    expect(
      appleFormName(JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' } })),
    ).toEqual({
      givenName: 'Ada',
      familyName: 'Lovelace',
    });
    expect(
      appleFormName(JSON.stringify({ name: { firstName: 'x'.repeat(150) } }))?.givenName,
    ).toHaveLength(100);
    expect(appleFormName('not json')).toBeUndefined();
    expect(appleFormName('null')).toBeUndefined();
    expect(appleFormName(undefined)).toBeUndefined();
  });

  it('matches a PKCE verifier to its S256 challenge only', () => {
    const verifier = 'v'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches('w'.repeat(64), challenge)).toBe(false);
    expect(pkceMatches(verifier, 'short')).toBe(false);
  });
});
