// The consent given at registration (UL-759) on real Postgres and Redis, for every way an account
// is created: email, GitHub in the browser and in an app, Google, Apple, Apple on Android. The
// providers are replaced where they prove an identity (google-signin, apple-signin and
// github-native int specs cover that part); the flows, the stored state and the rows are real.
import { createHash, randomUUID } from 'node:crypto';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { AppleIdentityTokenVerifier } from '../../src/modules/auth/apple/apple-identity-token.verifier.js';
import { AppleAuthClient } from '../../src/modules/auth/apple/apple.client.js';
import { AppleSignInService } from '../../src/modules/auth/apple/apple.service.js';
import { claimEmailOwnership } from '../../src/modules/auth/email-ownership.js';
import { GithubClient } from '../../src/modules/auth/github/github.client.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GoogleIdTokenVerifier } from '../../src/modules/auth/google/google-id-token.verifier.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { testPermit } from '../../src/modules/auth/registration-policy.testing.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { useStand } from './support/stand.js';

const EMAIL = 'ada@example.com';
const consent = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };
const unknown = { ...consent, termsVersion: '0.0-unknown' };
const ANDROID_LINK = 'app.example:/oauth/apple';

/** The identity travels as JSON in place of the signed token, its nonce included. */
const identityOf = (token: string) => JSON.parse(token) as { sub: string; nonce: string };

const spies = [
  vi.spyOn(PasswordBreachService.prototype, 'isBlocked').mockResolvedValue(false),
  vi.spyOn(GithubClient.prototype, 'isConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'isNativeConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'nativeRedirectUri').mockReturnValue('app.example:/oauth/gh'),
  vi
    .spyOn(GithubClient.prototype, 'authorizeUrl')
    .mockImplementation((state) => `https://github.com/login/oauth/authorize?state=${state}`),
  vi.spyOn(GithubClient.prototype, 'exchangeCode').mockResolvedValue('gho_token'),
  vi
    .spyOn(GithubClient.prototype, 'fetchUser')
    .mockResolvedValue({ id: 4242, login: 'ada', name: 'Ada' }),
  vi
    .spyOn(GithubClient.prototype, 'fetchEmails')
    .mockResolvedValue([{ email: EMAIL, primary: true, verified: true }]),
  vi.spyOn(GoogleIdTokenVerifier.prototype, 'isConfigured').mockReturnValue(true),
  vi
    .spyOn(GoogleIdTokenVerifier.prototype, 'verify')
    .mockImplementation((token) =>
      Promise.resolve({ ...identityOf(token), verifiedEmail: EMAIL, name: 'Ada' }),
    ),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'isConfigured').mockReturnValue(true),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'servicesId').mockReturnValue('com.example.web'),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'verify').mockImplementation((token) =>
    Promise.resolve({
      ...identityOf(token),
      audience: 'com.example.ios',
      verifiedEmail: EMAIL,
      privateRelay: false,
    }),
  ),
  vi
    .spyOn(AppleAuthClient.prototype, 'exchangeCode')
    .mockResolvedValue({ kind: 'unavailable', reason: 'test' }),
  vi
    .spyOn(
      AppleSignInService.prototype as unknown as { androidDeepLink: () => string },
      'androidDeepLink',
    )
    .mockReturnValue(ANDROID_LINK),
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

async function api(path: string, init: RequestInit = {}, instance = 0): Promise<Response> {
  return fetch(`${await stand.apps[instance]!.getUrl()}/api${path}`, {
    redirect: 'manual',
    ...init,
  });
}

const headers = { 'x-client': 'ios', 'x-app-version': '1.0.0', 'accept-language': 'ru-RU' };

function post(path: string, body: unknown, instance = 0): Promise<Response> {
  return api(
    path,
    {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    instance,
  );
}

async function read<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

type Consent = typeof consent | typeof unknown | undefined;

const register = (given: Consent) =>
  post('/auth/register', {
    name: 'Ada',
    email: EMAIL,
    password: 'example-passphrase',
    confirmPassword: 'example-passphrase',
    consent: given,
  });

/** `GET /auth/github` as the browser sends it from `site`, its cookie and its callback address. */
async function startGithub(given: Consent, site = 'same-origin') {
  const response = await api(`/auth/github?${new URLSearchParams(given).toString()}`, {
    headers: { cookie: 'locale=ru', 'sec-fetch-site': site },
  });
  expect(response.status).toBe(302);
  return {
    location: new URL(response.headers.get('location') ?? ''),
    cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '',
  };
}

/** GitHub sends the browser back; another instance answers, as behind the load balancer. */
async function finishGithub(flow: { location: URL; cookie: string }, extra = '') {
  const state = flow.location.searchParams.get('state') ?? '';
  const response = await api(
    `/auth/github/callback?code=c&state=${state}${extra}`,
    { headers: { cookie: flow.cookie } },
    1,
  );
  expect(response.headers.get('location')).toContain('#ticket=');
}

async function appleToken(): Promise<string> {
  const { nonce } = await read<{ nonce: string }>(await post('/auth/apple/nonce', {}));
  return JSON.stringify({ sub: 'apple-sub', nonce: sha256Hex(nonce) });
}

/** Every external way in: signs the same person in, with or without a consent. */
const external: [string, (given: Consent) => Promise<void>][] = [
  [
    'GitHub in the browser',
    async (given) => {
      await finishGithub(await startGithub(given));
    },
  ],
  [
    'GitHub in an app',
    async (given) => {
      const { state } = await read<{ state: string }>(
        await post('/auth/github/native/start', {
          codeChallenge: CHALLENGE,
          codeChallengeMethod: 'S256',
          consent: given,
        }),
      );
      const body = { code: 'c', state, codeVerifier: VERIFIER };
      await read(await post('/auth/github/native/complete', body, 1));
    },
  ],
  [
    'Google',
    async (given) => {
      const { nonce } = await read<{ nonce: string }>(await post('/auth/google/nonce', {}));
      const idToken = JSON.stringify({ sub: 'google-sub', nonce });
      await read(await post('/auth/google', { idToken, consent: given }));
    },
  ],
  [
    'Apple',
    async (given) => {
      const body = { identityToken: await appleToken(), authorizationCode: 'c', consent: given };
      await read(await post('/auth/apple', body));
    },
  ],
  [
    'Apple on Android',
    async (given) => {
      const { state, authorizeUrl } = await read<{ state: string; authorizeUrl: string }>(
        await post('/auth/apple/android/start', { codeChallenge: CHALLENGE, consent: given }),
      );
      const nonce = sha256Hex(new URL(authorizeUrl).searchParams.get('nonce') ?? '');
      const relayed = await api(
        '/auth/apple/android-callback',
        {
          method: 'POST',
          body: new URLSearchParams({
            state,
            code: 'c',
            id_token: JSON.stringify({ sub: 'apple-sub', nonce }),
          }),
        },
        1,
      );
      const code = new URL(relayed.headers.get('location') ?? '').searchParams.get('code');
      await read(await post('/auth/apple/android/complete', { code, codeVerifier: VERIFIER }));
    },
  ],
];

const users = () => stand.prisma.user.findMany({ where: { id: { not: DEFAULT_AUTHOR_ID } } });
const consents = () =>
  stand.prisma.userConsent.findMany({
    orderBy: { kind: 'asc' },
    select: { userId: true, kind: true, version: true, source: true, locale: true },
  });

async function expectOneAccountWithConsent(source: string): Promise<void> {
  const [user, ...others] = await users();
  expect(others).toEqual([]);
  const row = { userId: user!.id, source, locale: 'ru' };
  expect(await consents()).toEqual([
    { ...row, kind: 'PRIVACY_POLICY', version: PRIVACY_POLICY_VERSION },
    { ...row, kind: 'TERMS', version: TERMS_VERSION },
  ]);
}

describe('registration by email', () => {
  it('stores both versions with the time, the source and the language', async () => {
    const before = Date.now();
    expect((await register(consent)).status).toBe(201);

    await expectOneAccountWithConsent('REGISTER_EMAIL');
    for (const { acceptedAt } of await stand.prisma.userConsent.findMany()) {
      expect(acceptedAt.getTime()).toBeGreaterThan(before - 60_000);
      expect(acceptedAt.getTime()).toBeLessThan(Date.now() + 60_000);
    }
  });

  it('accepts a request without a consent, from an app that does not send it, and stores none', async () => {
    expect((await register(undefined)).status).toBe(201);
    expect(await users()).toHaveLength(1);
    expect(await consents()).toEqual([]);
  });

  it('refuses a version it does not know and creates nothing', async () => {
    expect((await register(unknown)).status).toBe(400);
    expect(await users()).toEqual([]);
  });

  it('adds nothing to the account that already holds the address', async () => {
    expect((await register(undefined)).status).toBe(201);
    expect((await register(consent)).status).toBe(409);
    expect(await consents()).toEqual([]);
  });

  it('creates no account when the consent cannot be stored', async () => {
    const repository = new RegisterRepository(stand.prisma as unknown as PrismaService);
    const broken = { ...consent, termsVersion: 'a\u0000b' };
    await expect(
      repository.create('Ada', await testPermit(EMAIL), '!', 'en', broken),
    ).rejects.toThrow();
    expect(await users()).toEqual([]);
    expect(await consents()).toEqual([]);
  });

  it('stores the version the person saw, even when it is not the current one', async () => {
    const repository = new RegisterRepository(stand.prisma as unknown as PrismaService);
    const seen = { privacyPolicyVersion: 'older-policy', termsVersion: 'older-terms' };
    await repository.create('Ada', await testPermit(EMAIL), '!', 'en', seen);
    expect((await consents()).map(({ version }) => version)).toEqual([
      'older-policy',
      'older-terms',
    ]);
  });
});

describe.each(external)('first sign-in with %s', (_name, signIn) => {
  it('stores the consent with the new account, and the next sign-in adds nothing', async () => {
    await signIn(consent);
    await expectOneAccountWithConsent('REGISTER_EXTERNAL');

    await signIn(consent);
    await expectOneAccountWithConsent('REGISTER_EXTERNAL');
  });

  it('creates the account without a consent and stores none', async () => {
    await signIn(undefined);
    expect(await users()).toHaveLength(1);
    expect(await consents()).toEqual([]);
  });

  it('writes no consent to an account that already exists', async () => {
    const data = { name: 'Ada', email: EMAIL, passwordHash: '!', emailVerifiedAt: new Date() };
    const { id } = await stand.prisma.user.create({ data });
    await signIn(consent);
    expect((await users()).map((user) => user.id)).toEqual([id]);
    expect(await consents()).toEqual([]);
  });
});

describe('the external starts', () => {
  it.each([
    ['/auth/google', { idToken: 't' }],
    ['/auth/apple', { identityToken: 't', authorizationCode: 'c' }],
    ['/auth/apple/android/start', { codeChallenge: CHALLENGE }],
    ['/auth/github/native/start', { codeChallenge: CHALLENGE, codeChallengeMethod: 'S256' }],
  ])('%s refuses a version it does not know', async (path, body) => {
    expect((await post(path, { ...body, consent: unknown })).status).toBe(400);
  });

  it('GitHub in the browser sends an unknown version back to the page, before GitHub', async () => {
    const { location, cookie } = await startGithub(unknown);
    expect(location.pathname).toBe('/login/github');
    expect(location.hash).toBe('#error=auth.github_state_invalid');
    expect(cookie).toBe('');
  });

  it('does not take a consent from a link on another site', async () => {
    await finishGithub(await startGithub(consent, 'cross-site'));
    expect(await users()).toHaveLength(1);
    expect(await consents()).toEqual([]);
  });

  it('does not take a consent from the callback address', async () => {
    const query = `&${new URLSearchParams(consent).toString()}`;
    await finishGithub(await startGithub(undefined), query);
    expect(await users()).toHaveLength(1);
    expect(await consents()).toEqual([]);
  });
});

describe('the rows belong to one account', () => {
  const identity = {
    name: 'Ada',
    locale: 'ru' as const,
    providerAccountId: '4242',
    providerLogin: 'ada',
    consent,
  };
  let repository: GithubOAuthRepository;
  beforeEach(() => {
    repository = new GithubOAuthRepository(stand.prisma as unknown as PrismaService);
  });

  it('two first sign-ins of one person at once leave one account and one pair of rows', async () => {
    const created = await Promise.all([
      repository.createUserWithLink({ ...identity, permit: await testPermit(EMAIL) }),
      repository.createUserWithLink({ ...identity, permit: await testPermit(EMAIL) }),
    ]);
    expect(created.filter((user) => user === null)).toHaveLength(1);
    await expectOneAccountWithConsent('REGISTER_EXTERNAL');
  });

  it('a provider account linked to somebody else leaves no account and no rows', async () => {
    const other = await stand.prisma.user.create({
      data: { name: 'Ben', email: `${randomUUID()}@example.com`, passwordHash: '!' },
    });
    await repository.upsertLink(other.id, '4242', 'ada', null);
    await expect(
      repository.createUserWithLink({ ...identity, permit: await testPermit(EMAIL) }),
    ).rejects.toThrow();
    expect((await users()).map((user) => user.id)).toEqual([other.id]);
    expect(await consents()).toEqual([]);
  });

  it('the owner of the address does not inherit the consent of whoever registered it', async () => {
    await register(consent);
    const [user] = await users();
    await stand.prisma.$transaction((tx) => claimEmailOwnership(tx, user!.id));
    expect(await users()).toHaveLength(1);
    expect(await consents()).toEqual([]);
  });

  it('they go with the account and with no other', async () => {
    await register(consent);
    const [ada] = await users();
    await repository.createUserWithLink({
      ...identity,
      permit: await testPermit('ben@example.com'),
    });
    await stand.prisma.user.delete({ where: { id: ada!.id } });
    await expectOneAccountWithConsent('REGISTER_EXTERNAL');
  });
});
