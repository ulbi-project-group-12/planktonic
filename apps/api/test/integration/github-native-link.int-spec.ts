// Linking a GitHub account from the native apps (UL-776) on real Postgres and Redis: the signed-in
// user's PKCE pair, the single-use state across instances, the link row written like the web
// confirmation, and every foreign state or verifier refused before the code reaches GitHub.
// GitHub itself is the only fake: the client's network calls are replaced, everything behind them
// is real.
import { createHash } from 'node:crypto';
import {
  GithubNativeBadRequestResponseSchema,
  GithubNativeStartResponseSchema,
  LoginResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { GithubClient } from '../../src/modules/auth/github/github.client.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { useStand } from './support/stand.js';

const REDIRECT = 'app.example:/oauth/github';
const GH_USER = { id: 4242, login: 'octonative', name: 'Octo Native' };
const GH_USER_B = { id: 5252, login: 'othernative', name: 'Other Native' };

const authorizeUrl = vi
  .spyOn(GithubClient.prototype, 'authorizeUrl')
  .mockImplementation(
    (state: string, challenge: string) =>
      `https://github.com/login/oauth/authorize?state=${state}&code_challenge=${challenge}`,
  );
const spies = [
  vi.spyOn(GithubClient.prototype, 'isNativeConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'nativeRedirectUri').mockReturnValue(REDIRECT),
  authorizeUrl,
  vi.spyOn(PasswordBreachService.prototype, 'isBlocked').mockResolvedValue(false),
];
const exchangeCode = vi.spyOn(GithubClient.prototype, 'exchangeCode');
const fetchUser = vi.spyOn(GithubClient.prototype, 'fetchUser');
const fetchEmails = vi.spyOn(GithubClient.prototype, 'fetchEmails');
afterAll(() => {
  for (const spy of [...spies, exchangeCode, fetchUser, fetchEmails]) spy.mockRestore();
});

beforeEach(() => {
  authorizeUrl.mockClear();
  exchangeCode.mockReset().mockResolvedValue('gho_native');
  fetchUser.mockReset().mockResolvedValue(GH_USER);
  fetchEmails
    .mockReset()
    .mockResolvedValue([{ email: 'octonative@example.com', primary: true, verified: true }]);
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const jwt = new JwtService();
const password = 'example-passphrase';
const native = {
  'content-type': 'application/json',
  'x-client': 'android',
  'x-app-version': '1.0.0',
};

function pkce(seed: string) {
  const verifier = seed.repeat(64).slice(0, 64);
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

/** A registered and confirmed user with a real sign-in: the access token the app would hold. */
async function signedInUser(email: string): Promise<{ userId: string; accessToken: string }> {
  const registered = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  expect(registered.status).toBe(201);
  await stand.prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
  const login = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(login.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  return { userId: jwt.decode<{ sub: string }>(accessToken).sub, accessToken };
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  instance = 0,
): Promise<Response> {
  return fetch(await url(path, instance), {
    method: 'POST',
    headers: { ...native, ...headers },
    body: JSON.stringify(body),
  });
}

function auth(accessToken: string): Record<string, string> {
  return { authorization: `Bearer ${accessToken}` };
}

async function startLink(accessToken: string, challenge: string, instance = 0): Promise<string> {
  const response = await post(
    '/auth/github/native/link/start',
    { codeChallenge: challenge, codeChallengeMethod: 'S256' },
    auth(accessToken),
    instance,
  );
  expect(response.status).toBe(200);
  return GithubNativeStartResponseSchema.parse(await response.json()).state;
}

function completeLink(accessToken: string, body: unknown, instance = 0): Promise<Response> {
  return post('/auth/github/native/link/complete', body, auth(accessToken), instance);
}

it('links the GitHub account to the caller across instances, with the account picker', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('a');
  // Started on one instance, finished on the other: the state lives in the shared Redis.
  const state = await startLink(ada.accessToken, challenge, 0);
  expect(authorizeUrl).toHaveBeenCalledWith(state, challenge, 'native', {
    prompt: 'select_account',
  });

  const response = await completeLink(
    ada.accessToken,
    { code: 'gh-code', state, codeVerifier: verifier },
    1,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    provider: 'github',
    login: 'octonative',
    email: 'octonative@example.com',
  });
  expect(exchangeCode).toHaveBeenCalledWith('gh-code', verifier, 'native');

  const link = await stand.prisma.externalAccount.findFirstOrThrow({
    where: { userId: ada.userId },
  });
  expect(link.providerAccountId).toBe(String(GH_USER.id));
});

it('refuses a repeated state', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('b');
  const state = await startLink(ada.accessToken, challenge);
  const first = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(first.status).toBe(200);

  const repeated = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(repeated.status).toBe(400);
  expect(await repeated.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  expect(exchangeCode).toHaveBeenCalledTimes(1);
});

it("refuses another user's state, before the code reaches GitHub", async () => {
  const ada = await signedInUser('ada@example.com');
  const eve = await signedInUser('eve@example.com');
  const { verifier, challenge } = pkce('c');
  const state = await startLink(ada.accessToken, challenge);

  const response = await completeLink(eve.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  expect(exchangeCode).not.toHaveBeenCalled();
  // The state is spent with the attempt: even its owner cannot use it now.
  const late = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(late.status).toBe(400);
});

it('refuses a wrong verifier and spends the state, without calling GitHub', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('d');
  const state = await startLink(ada.accessToken, challenge);

  const foreign = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: pkce('e').verifier,
  });
  expect(foreign.status).toBe(400);
  expect(await foreign.json()).toMatchObject({ code: 'auth.github_state_invalid' });

  const late = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(late.status).toBe(400);
  expect(exchangeCode).not.toHaveBeenCalled();
});

it('a sign-in state cannot finish a link and a link state cannot finish a sign-in', async () => {
  const ada = await signedInUser('ada@example.com');
  const linkPair = pkce('f');
  const linkState = await startLink(ada.accessToken, linkPair.challenge);
  const signinPair = pkce('g');
  const signinStart = await post('/auth/github/native/start', {
    codeChallenge: signinPair.challenge,
    codeChallengeMethod: 'S256',
  });
  expect(signinStart.status).toBe(200);
  const signinState = GithubNativeStartResponseSchema.parse(await signinStart.json()).state;

  const linkWithSigninState = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: signinState,
    codeVerifier: signinPair.verifier,
  });
  expect(linkWithSigninState.status).toBe(400);
  expect(await linkWithSigninState.json()).toMatchObject({ code: 'auth.github_state_invalid' });

  const signinWithLinkState = await post('/auth/github/native/complete', {
    code: 'gh-code',
    state: linkState,
    codeVerifier: linkPair.verifier,
  });
  expect(signinWithLinkState.status).toBe(400);
  expect(await signinWithLinkState.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  expect(exchangeCode).not.toHaveBeenCalled();
  // A failed cross-flow use spends nothing: each state still serves its own flow.
  const signin = await post('/auth/github/native/complete', {
    code: 'gh-code',
    state: signinState,
    codeVerifier: signinPair.verifier,
  });
  expect(signin.status).toBe(200);
});

it('answers 409 when the GitHub account belongs to another user', async () => {
  const ada = await signedInUser('ada@example.com');
  const first = pkce('h');
  const firstState = await startLink(ada.accessToken, first.challenge);
  const linked = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: firstState,
    codeVerifier: first.verifier,
  });
  expect(linked.status).toBe(200);

  const eve = await signedInUser('eve@example.com');
  const second = pkce('i');
  const secondState = await startLink(eve.accessToken, second.challenge);
  const taken = await completeLink(eve.accessToken, {
    code: 'gh-code',
    state: secondState,
    codeVerifier: second.verifier,
  });
  expect(taken.status).toBe(409);
  expect(await taken.json()).toMatchObject({ code: 'auth.github_account_taken' });
});

it('refuses a completion without a native X-Client', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('j');
  const state = await startLink(ada.accessToken, challenge);

  const response = await fetch(await url('/auth/github/native/link/complete'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ada.accessToken}` },
    body: JSON.stringify({ code: 'gh-code', state, codeVerifier: verifier }),
  });
  expect(response.status).toBe(400);
  const body = GithubNativeBadRequestResponseSchema.parse(await response.json());
  expect(body.code).toBe('request.invalid');
  expect(exchangeCode).not.toHaveBeenCalled();
});

it('refuses a completion with an unknown X-Client', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('j2');
  const state = await startLink(ada.accessToken, challenge);

  const response = await post(
    '/auth/github/native/link/complete',
    { code: 'gh-code', state, codeVerifier: verifier },
    { ...auth(ada.accessToken), 'x-client': 'desktop' },
  );

  expect(response.status).toBe(400);
  const body = GithubNativeBadRequestResponseSchema.parse(await response.json());
  expect(body.code).toBe('app.client_invalid');
  expect(exchangeCode).not.toHaveBeenCalled();
});

it('refuses a completion with a malformed X-App-Version', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('j3');
  const state = await startLink(ada.accessToken, challenge);

  const response = await post(
    '/auth/github/native/link/complete',
    { code: 'gh-code', state, codeVerifier: verifier },
    { ...auth(ada.accessToken), 'x-app-version': 'new' },
  );

  expect(response.status).toBe(400);
  const body = GithubNativeBadRequestResponseSchema.parse(await response.json());
  expect(body.code).toBe('app.version_invalid');
  expect(exchangeCode).not.toHaveBeenCalled();
});

it('answers 401 and writes nothing when the user is deactivated during completion', async () => {
  const ada = await signedInUser('ada@example.com');
  const { verifier, challenge } = pkce('l');
  const state = await startLink(ada.accessToken, challenge);
  fetchEmails.mockImplementationOnce(async () => {
    await stand.prisma.user.update({
      where: { id: ada.userId },
      data: { deactivatedAt: new Date() },
    });
    return [{ email: 'octonative@example.com', primary: true, verified: true }];
  });

  const response = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: 'auth.unauthorized' });
  expect(
    await stand.prisma.externalAccount.findFirst({ where: { userId: ada.userId } }),
  ).toBeNull();
});

it('answers 400 and keeps another account linked after the start', async () => {
  const ada = await signedInUser('ada@example.com');
  const first = pkce('m');
  const firstState = await startLink(ada.accessToken, first.challenge);
  // Elsewhere the user starts over and links account B before the first flow for A completes.
  const second = pkce('n');
  const secondState = await startLink(ada.accessToken, second.challenge);
  fetchUser.mockResolvedValueOnce(GH_USER_B);
  const other = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: secondState,
    codeVerifier: second.verifier,
  });
  expect(other.status).toBe(200);

  const response = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: firstState,
    codeVerifier: first.verifier,
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  const link = await stand.prisma.externalAccount.findFirstOrThrow({
    where: { userId: ada.userId },
  });
  expect(link.providerAccountId).toBe(String(GH_USER_B.id));
});

it('answers 400 when the account was linked and unlinked after the start', async () => {
  const ada = await signedInUser('ada@example.com');
  const first = pkce('o');
  const firstState = await startLink(ada.accessToken, first.challenge);
  // Link the same GitHub account through another flow, then revoke it before the first finishes.
  const second = pkce('p');
  const secondState = await startLink(ada.accessToken, second.challenge);
  const linked = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: secondState,
    codeVerifier: second.verifier,
  });
  expect(linked.status).toBe(200);
  const unlink = await fetch(await url('/auth/linked-accounts/github'), {
    method: 'DELETE',
    headers: auth(ada.accessToken),
  });
  expect(unlink.status).toBe(200);

  const response = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: firstState,
    codeVerifier: first.verifier,
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  expect(
    await stand.prisma.externalAccount.findFirst({ where: { userId: ada.userId } }),
  ).toBeNull();
  const tombstone = await stand.prisma.externalAccountTombstone.findFirst({
    where: {
      userId: ada.userId,
      provider: 'github',
      providerAccountId: String(GH_USER.id),
    },
  });
  expect(tombstone).not.toBeNull();
});

it('replaces the link that existed at the start when nothing changed meanwhile', async () => {
  const ada = await signedInUser('ada@example.com');
  // Account B is already linked when the flow for account A starts.
  const initial = pkce('q');
  const initialState = await startLink(ada.accessToken, initial.challenge);
  fetchUser.mockResolvedValueOnce(GH_USER_B);
  const initialLink = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state: initialState,
    codeVerifier: initial.verifier,
  });
  expect(initialLink.status).toBe(200);

  const pair = pkce('r');
  const state = await startLink(ada.accessToken, pair.challenge);
  const response = await completeLink(ada.accessToken, {
    code: 'gh-code',
    state,
    codeVerifier: pair.verifier,
  });

  expect(response.status).toBe(200);
  const link = await stand.prisma.externalAccount.findFirstOrThrow({
    where: { userId: ada.userId },
  });
  expect(link.providerAccountId).toBe(String(GH_USER.id));
});

it('refuses an unauthenticated start and completion', async () => {
  const { verifier, challenge } = pkce('k');
  const start = await post('/auth/github/native/link/start', {
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
  });
  expect(start.status).toBe(401);

  const complete = await post('/auth/github/native/link/complete', {
    code: 'gh-code',
    state: 'Z'.repeat(43),
    codeVerifier: verifier,
  });
  expect(complete.status).toBe(401);
  expect(exchangeCode).not.toHaveBeenCalled();
});

it("lists and unlinks the caller's own account only", async () => {
  const ada = await signedInUser('ada@example.com');
  const bob = await signedInUser('bob@example.com');
  const { verifier, challenge } = pkce('q');
  const state = await startLink(ada.accessToken, challenge);
  const body = { code: 'gh-code', state, codeVerifier: verifier };
  expect((await completeLink(ada.accessToken, body)).status).toBe(200);
  const accounts = async (path: string, method: string, headers = {}) =>
    fetch(await url(`/auth/linked-accounts${path}`), { method, headers });

  const own = await accounts('', 'GET', auth(ada.accessToken));
  expect(await own.json()).toMatchObject([{ login: GH_USER.login }]);
  const others = await accounts('', 'GET', auth(bob.accessToken));
  expect([others.status, await others.json()]).toEqual([200, []]);
  expect((await accounts('/github', 'DELETE', auth(bob.accessToken))).status).toBe(404);
  expect((await accounts('', 'GET')).status).toBe(401);
  expect((await accounts('/github', 'DELETE')).status).toBe(401);

  const links = await stand.prisma.externalAccount.findMany({ select: { userId: true } });
  expect(links).toEqual([{ userId: ada.userId }]);
});
