// Sign-in with GitHub and the app's own second factor (UL-495) on real Postgres and Redis.
// GitHub proves who the person is, never how: its OAuth answer carries no amr/acr, and the
// `two_factor_authentication` flag of `/user` only says 2FA is enabled there (NIST SP 800-63C-4).
// So an account with TOTP gets the challenge of the password sign-in on both GitHub paths — the
// web redirect flow and the native PKCE flow — and no session before it. GitHub itself is the only
// fake: the client's network calls are replaced, everything behind them is real.
import { createHash } from 'node:crypto';
import {
  GithubCompleteResponseSchema,
  GithubNativeCompleteResponseSchema,
  GithubNativeStartResponseSchema,
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubClient } from '../../src/modules/auth/github/github.client.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { useStand } from './support/stand.js';

const EMAIL = 'octo-totp@example.com';
const PASSWORD = 'github-two-factor-passphrase';
const GH_USER = { id: 7331, login: 'octototp', name: 'Octo Totp' };
const NATIVE_REDIRECT = 'app.example:/oauth/github';

const spies = [
  vi.spyOn(GithubClient.prototype, 'isConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'isNativeConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'nativeRedirectUri').mockReturnValue(NATIVE_REDIRECT),
  vi
    .spyOn(GithubClient.prototype, 'authorizeUrl')
    .mockImplementation(
      (state: string) => `https://github.com/login/oauth/authorize?state=${state}`,
    ),
];
const exchangeCode = vi.spyOn(GithubClient.prototype, 'exchangeCode');
const fetchUser = vi.spyOn(GithubClient.prototype, 'fetchUser');
const fetchEmails = vi.spyOn(GithubClient.prototype, 'fetchEmails');
afterAll(() => {
  for (const spy of [...spies, exchangeCode, fetchUser, fetchEmails]) spy.mockRestore();
});

beforeEach(() => {
  exchangeCode.mockReset().mockResolvedValue('gho_token');
  fetchUser.mockReset().mockResolvedValue(GH_USER);
  // GitHub vouches for the same verified address the local account holds: the sign-in links it.
  fetchEmails.mockReset().mockResolvedValue([{ email: EMAIL, primary: true, verified: true }]);
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const jwt = new JwtService();
const NATIVE = { 'x-client': 'android', 'x-app-version': '1.0.0' };

async function url(path: string): Promise<string> {
  return `${await stand.apps[0]!.getUrl()}/api${path}`;
}

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(await url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A verified password account; with `totp`, two-factor authentication is on. */
async function account(totp: boolean): Promise<{ userId: string; secret?: string; step: number }> {
  const registered = await post('/auth/register', {
    name: 'Octo',
    email: EMAIL,
    password: PASSWORD,
    confirmPassword: PASSWORD,
  });
  expect(registered.status).toBe(201);
  await stand.prisma.user.updateMany({
    where: { email: EMAIL },
    data: { emailVerifiedAt: new Date() },
  });
  const user = await stand.prisma.user.findFirstOrThrow({
    where: { email: EMAIL },
    select: { id: true },
  });
  const step = Math.floor(Date.now() / 1000 / 30);
  if (!totp) return { userId: user.id, step };

  const login = await post('/auth/login', { email: EMAIL, password: PASSWORD });
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  const bearer = { authorization: `Bearer ${accessToken}` };
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  expect((await post('/auth/reauth', { password: PASSWORD }, bearer)).status).toBe(200);
  const setup = TwoFactorSetupStartResponseSchema.parse(
    await (await post('/auth/two-factor/setup', {}, bearer)).json(),
  );
  const confirmed = await post(
    '/auth/two-factor/confirm',
    { code: totpAt(setup.secret, step) },
    bearer,
  );
  expect(confirmed.status).toBe(200);
  return { userId: user.id, secret: setup.secret, step };
}

/** The sessions of the user, of either client: the challenge must not write one. */
function sessionCount(userId: string): Promise<number> {
  return stand.prisma.session.count({ where: { userId } });
}

describe('the web redirect flow', () => {
  /** start → callback → the ticket of the fragment, with the flow's nonce cookie. */
  async function ticket(next: string): Promise<{ ticket: string; cookie: string }> {
    const started = await fetch(await url(`/auth/github?next=${encodeURIComponent(next)}`), {
      redirect: 'manual',
    });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const cookie = (started.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const callback = await fetch(await url(`/auth/github/callback?code=c&state=${state}`), {
      redirect: 'manual',
      headers: { cookie },
    });
    expect(callback.status).toBe(302);
    const spent = /#ticket=(.{43})$/.exec(callback.headers.get('location') ?? '')?.[1];
    if (!spent) throw new Error(`no ticket in ${callback.headers.get('location') ?? ''}`);
    return { ticket: spent, cookie };
  }

  it('signs an account without two-factor authentication in at once', async () => {
    const { userId } = await account(false);
    const flow = await ticket('/invite/abc');

    const completed = await post(
      '/auth/github/complete',
      { ticket: flow.ticket },
      {
        cookie: flow.cookie,
      },
    );

    expect(completed.status).toBe(200);
    const body = GithubCompleteResponseSchema.parse(await completed.json());
    expect(body.next).toBe('/invite/abc');
    expect(jwt.decode<{ sub: string }>(body.accessToken).sub).toBe(userId);
  });

  it('stops an account with TOTP at the challenge, then signs it in with the code', async () => {
    const { userId, secret, step } = await account(true);
    const before = await sessionCount(userId);
    const flow = await ticket('/invite/abc');

    const challenged = await post(
      '/auth/github/complete',
      { ticket: flow.ticket },
      {
        cookie: flow.cookie,
      },
    );

    expect(challenged.status).toBe(401);
    expect(challenged.headers.get('set-cookie')).toBeNull();
    const { twoFactorTicket } = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());
    expect(await sessionCount(userId)).toBe(before);
    // The sign-in ticket went with the challenge: it does not become a session on a second try.
    const replayed = await post(
      '/auth/github/complete',
      { ticket: flow.ticket },
      {
        cookie: flow.cookie,
      },
    );
    expect(replayed.status).toBe(400);

    // The confirmation spent this step's code; the login takes the next one (inside the window).
    const completed = await post('/auth/login/two-factor', {
      ticket: twoFactorTicket,
      code: totpAt(secret!, step + 1),
    });
    expect(completed.status).toBe(200);
    const session = LoginResponseSchema.parse(await completed.json());
    expect(jwt.decode<{ sub: string }>(session.accessToken).sub).toBe(userId);
    // The return address of the GitHub flow survives the second step.
    expect(session.next).toBe('/invite/abc');
  });
});

describe('the native PKCE flow', () => {
  async function complete(): Promise<Response> {
    const verifier = 'n'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const started = await post(
      '/auth/github/native/start',
      { codeChallenge: challenge, codeChallengeMethod: 'S256' },
      NATIVE,
    );
    expect(started.status).toBe(200);
    const { state } = GithubNativeStartResponseSchema.parse(await started.json());
    return post(
      '/auth/github/native/complete',
      { code: 'c', state, codeVerifier: verifier },
      NATIVE,
    );
  }

  it('signs an account without two-factor authentication in at once', async () => {
    const { userId } = await account(false);

    const response = await complete();

    expect(response.status).toBe(200);
    const body = GithubNativeCompleteResponseSchema.parse(await response.json());
    expect(jwt.decode<{ sub: string }>(body.accessToken).sub).toBe(userId);
  });

  it('answers an account with TOTP the challenge of Google and Apple, then a native session', async () => {
    const { userId, secret, step } = await account(true);
    const before = await sessionCount(userId);

    const challenged = await complete();

    expect(challenged.status).toBe(401);
    const { twoFactorTicket } = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());
    expect(await sessionCount(userId)).toBe(before);

    const completed = await post(
      '/auth/login/two-factor',
      { ticket: twoFactorTicket, code: totpAt(secret!, step + 1) },
      NATIVE,
    );
    expect(completed.status).toBe(200);
    const session = LoginResponseSchema.parse(await completed.json());
    const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(session.accessToken);
    expect(sub).toBe(userId);
    const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: sid } });
    expect(row.client).toBe('ANDROID');
  });
});
