// Sign-in with GitHub from the native apps (UL-495) on real Postgres and Redis: the app's PKCE
// pair, the single-use state across instances, the session with the refresh token in the body,
// and a foreign state or verifier refused before the code reaches GitHub. GitHub itself is the
// only fake: the client's network calls are replaced, everything behind them is real.
import { createHash } from 'node:crypto';
import {
  GithubNativeCompleteResponseSchema,
  GithubNativeStartResponseSchema,
  RefreshResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { GithubClient } from '../../src/modules/auth/github/github.client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { useStand } from './support/stand.js';

const REDIRECT = 'app.example:/oauth/github';
const GH_USER = { id: 4242, login: 'octonative', name: 'Octo Native' };

const spies = [
  vi.spyOn(GithubClient.prototype, 'isNativeConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'nativeRedirectUri').mockReturnValue(REDIRECT),
  vi
    .spyOn(GithubClient.prototype, 'authorizeUrl')
    .mockImplementation(
      (state: string, challenge: string) =>
        `https://github.com/login/oauth/authorize?state=${state}&code_challenge=${challenge}`,
    ),
];
const exchangeCode = vi.spyOn(GithubClient.prototype, 'exchangeCode');
const fetchUser = vi.spyOn(GithubClient.prototype, 'fetchUser');
const fetchEmails = vi.spyOn(GithubClient.prototype, 'fetchEmails');
afterAll(() => {
  for (const spy of [...spies, exchangeCode, fetchUser, fetchEmails]) spy.mockRestore();
});

beforeEach(() => {
  exchangeCode.mockReset().mockResolvedValue('gho_native');
  fetchUser.mockReset().mockResolvedValue(GH_USER);
  fetchEmails
    .mockReset()
    .mockResolvedValue([{ email: 'octonative@example.com', primary: true, verified: true }]);
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const jwt = new JwtService();
const native = {
  'content-type': 'application/json',
  'x-client': 'android',
  'x-app-version': '1.0.0',
};

function pkce(seed: string) {
  const verifier = seed.repeat(64).slice(0, 64);
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function post(path: string, body: unknown, instance = 0): Promise<Response> {
  return fetch(`${await stand.apps[instance]!.getUrl()}/api${path}`, {
    method: 'POST',
    headers: native,
    body: JSON.stringify(body),
  });
}

async function start(challenge: string, instance = 0): Promise<string> {
  const response = await post(
    '/auth/github/native/start',
    { codeChallenge: challenge, codeChallengeMethod: 'S256' },
    instance,
  );
  expect(response.status).toBe(200);
  return GithubNativeStartResponseSchema.parse(await response.json()).state;
}

it('creates the account and a native session, then refreshes it with the body token', async () => {
  const { verifier, challenge } = pkce('a');
  // Started on one instance, finished on the other: the state lives in the shared Redis.
  const state = await start(challenge, 0);

  const response = await post(
    '/auth/github/native/complete',
    { code: 'gh-code', state, codeVerifier: verifier },
    1,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toBeNull();
  const session = GithubNativeCompleteResponseSchema.parse(await response.json());
  expect(exchangeCode).toHaveBeenCalledWith('gh-code', verifier, 'native');

  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(session.accessToken);
  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: sid } });
  expect(row).toMatchObject({ userId: sub, client: 'ANDROID', revokedAt: null });
  const link = await stand.prisma.externalAccount.findFirstOrThrow({ where: { userId: sub } });
  expect(link.providerAccountId).toBe(String(GH_USER.id));

  const refreshed = await post('/auth/refresh', { refreshToken: session.refreshToken });
  expect(refreshed.status).toBe(200);
  expect(RefreshResponseSchema.parse(await refreshed.json()).refreshToken).toBeTruthy();
});

it('signs the same GitHub account in again through its link', async () => {
  const first = pkce('b');
  const firstState = await start(first.challenge);
  const created = await post('/auth/github/native/complete', {
    code: 'one',
    state: firstState,
    codeVerifier: first.verifier,
  });
  const firstUser = jwt.decode<{ sub: string }>(
    GithubNativeCompleteResponseSchema.parse(await created.json()).accessToken,
  ).sub;

  const second = pkce('c');
  const secondState = await start(second.challenge);
  const again = await post('/auth/github/native/complete', {
    code: 'two',
    state: secondState,
    codeVerifier: second.verifier,
  });
  expect(again.status).toBe(200);
  const body = GithubNativeCompleteResponseSchema.parse(await again.json());
  expect(jwt.decode<{ sub: string }>(body.accessToken).sub).toBe(firstUser);
  // The stand seeds the placeholder author before every test; only GitHub's user counts here.
  expect(await stand.prisma.user.count({ where: { id: { not: DEFAULT_AUTHOR_ID } } })).toBe(1);
});

it('refuses a foreign verifier and spends the state, without calling GitHub', async () => {
  const { verifier, challenge } = pkce('d');
  const state = await start(challenge);

  const foreign = await post('/auth/github/native/complete', {
    code: 'gh-code',
    state,
    codeVerifier: pkce('e').verifier,
  });
  expect(foreign.status).toBe(400);
  expect(await foreign.json()).toMatchObject({ code: 'auth.github_state_invalid' });

  const late = await post('/auth/github/native/complete', {
    code: 'gh-code',
    state,
    codeVerifier: verifier,
  });
  expect(late.status).toBe(400);
  expect(exchangeCode).not.toHaveBeenCalled();
  expect(await stand.prisma.session.count()).toBe(0);
});

it('refuses a foreign state', async () => {
  const { verifier, challenge } = pkce('f');
  await start(challenge);

  const response = await post('/auth/github/native/complete', {
    code: 'gh-code',
    state: 'Z'.repeat(43),
    codeVerifier: verifier,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'auth.github_state_invalid' });
  expect(exchangeCode).not.toHaveBeenCalled();
});
