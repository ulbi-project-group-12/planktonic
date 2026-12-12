import {
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  PasskeyListResponseSchema,
  PasskeyLoginOptionsResponseSchema,
  PasskeyRegistrationOptionsResponseSchema,
  PasskeySchema,
  TwoFactorSetupConfirmResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { appPublicUrl } from '../../src/core/config/env.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { SessionIssuer } from '../../src/modules/auth/session/session-issuer.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { SoftAuthenticator } from './support/soft-authenticator.js';
import { useStand } from './support/stand.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const password = 'passkey-integration-passphrase';
// The api's own reading of the same environment: the web origin passkeys are made for.
const origin = new URL(appPublicUrl({ APP_PUBLIC_URL: process.env.APP_PUBLIC_URL })).origin;

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${await stand.apps[0]!.getUrl()}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return api(path, { method: 'POST', body: JSON.stringify(body) }, token);
}

async function codeOf(response: Response): Promise<string | undefined> {
  return ((await response.json()) as { code?: string }).code;
}

async function signUp(email: string): Promise<{ id: string; accessToken: string }> {
  const registration = await post('/api/auth/register', {
    name: 'Grace',
    email,
    password,
    confirmPassword: password,
  });
  expect(registration.status).toBe(201);
  const { id } = (await registration.json()) as { id: string };
  await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const login = await post('/api/auth/login', { email, password });
  expect(login.status).toBe(200);
  return { id, accessToken: LoginResponseSchema.parse(await login.json()).accessToken };
}

/** Turns TOTP on through the api and returns the recovery codes (each proves the factor once). */
async function enableTwoFactor(accessToken: string): Promise<string[]> {
  // Setup needs a recent re-authentication of the session (UL-484).
  expect((await post('/api/auth/reauth', { password }, accessToken)).status).toBe(200);
  const setup = TwoFactorSetupStartResponseSchema.parse(
    await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
  );
  const code = totpAt(setup.secret, Math.floor(Date.now() / 1000 / 30));
  const confirm = await post('/api/auth/two-factor/confirm', { code }, accessToken);
  expect(confirm.status).toBe(200);
  return TwoFactorSetupConfirmResponseSchema.parse(await confirm.json()).recoveryCodes;
}

async function addPasskey(
  accessToken: string,
  proof: { password?: string; code?: string },
): Promise<SoftAuthenticator> {
  const started = await post('/api/auth/passkeys/registration-options', proof, accessToken);
  expect(started.status).toBe(200);
  const { options } = PasskeyRegistrationOptionsResponseSchema.parse(await started.json());
  const authenticator = new SoftAuthenticator({ origin, rpId: options.rp.id ?? '' });
  const added = await post(
    '/api/auth/passkeys',
    { credential: authenticator.create(options), name: 'Test key' },
    accessToken,
  );
  expect(added.status).toBe(201);
  expect(PasskeySchema.parse(await added.json())).toMatchObject({ name: 'Test key' });
  return authenticator;
}

async function passkeySignIn(authenticator: SoftAuthenticator): Promise<Response> {
  const started = await post('/api/auth/login/passkey/options', {});
  expect(started.status).toBe(200);
  const { options } = PasskeyLoginOptionsResponseSchema.parse(await started.json());
  expect(options.userVerification).toBe('required');
  return post('/api/auth/login/passkey', { credential: authenticator.get(options) });
}

describe('passkeys API (UL-530)', () => {
  it('adds a passkey after the password, signs in with it and records the counter', async () => {
    const { id, accessToken } = await signUp(`passkey-${crypto.randomUUID()}@example.com`);

    const wrong = await post(
      '/api/auth/passkeys/registration-options',
      { password: 'not-the-password' },
      accessToken,
    );
    expect(wrong.status).toBe(403);
    expect(await codeOf(wrong)).toBe('auth.invalid_credentials');

    const authenticator = await addPasskey(accessToken, { password });
    const stored = await stand.prisma.passkey.findFirstOrThrow({ where: { userId: id } });
    expect(stored.credentialId).toBe(authenticator.id);
    expect(stored.counter).toBe(0n);

    const listed = PasskeyListResponseSchema.parse(
      await (await api('/api/auth/passkeys', {}, accessToken)).json(),
    );
    expect(listed.passkeys).toEqual([
      expect.objectContaining({ id: stored.id, name: 'Test key', lastUsedAt: null }),
    ]);

    const signedIn = await passkeySignIn(authenticator);
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get('set-cookie')).toMatch(/refresh_token=/);
    const { accessToken: passkeyToken } = LoginResponseSchema.parse(await signedIn.json());
    expect((await api('/api/auth/me', {}, passkeyToken)).status).toBe(200);

    const used = await stand.prisma.passkey.findUniqueOrThrow({ where: { id: stored.id } });
    expect(used.counter).toBe(1n);
    expect(used.lastUsedAt).not.toBeNull();
  });

  it('counts as both factors: no two-factor step when TOTP is on', async () => {
    const email = `passkey-2fa-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await signUp(email);
    const recoveryCodes = await enableTwoFactor(accessToken);

    // With TOTP on, the password alone does not re-authenticate.
    const passwordOnly = await post(
      '/api/auth/passkeys/registration-options',
      { password },
      accessToken,
    );
    expect(passwordOnly.status).toBe(403);
    expect(await codeOf(passwordOnly)).toBe('auth.two_factor_invalid');

    const authenticator = await addPasskey(accessToken, { password, code: recoveryCodes[0] });

    const passwordLogin = await post('/api/auth/login', { email, password });
    expect(passwordLogin.status).toBe(401);
    LoginTwoFactorRequiredResponseSchema.parse(await passwordLogin.json());

    const signedIn = await passkeySignIn(authenticator);
    expect(signedIn.status).toBe(200);
    LoginResponseSchema.parse(await signedIn.json());
  });

  it('spends a sign-in challenge once and refuses a phishing origin', async () => {
    const { accessToken } = await signUp(`passkey-replay-${crypto.randomUUID()}@example.com`);
    const authenticator = await addPasskey(accessToken, { password });

    const started = PasskeyLoginOptionsResponseSchema.parse(
      await (await post('/api/auth/login/passkey/options', {})).json(),
    );
    const credential = authenticator.get(started.options);
    expect((await post('/api/auth/login/passkey', { credential })).status).toBe(200);
    const replay = await post('/api/auth/login/passkey', { credential });
    expect(replay.status).toBe(401);
    expect(await codeOf(replay)).toBe('auth.passkey_invalid');

    const next = PasskeyLoginOptionsResponseSchema.parse(
      await (await post('/api/auth/login/passkey/options', {})).json(),
    );
    const phished = await post('/api/auth/login/passkey', {
      credential: authenticator.get(next.options, { origin: 'https://evil.example' }),
    });
    expect(phished.status).toBe(401);
  });

  it('removes a passkey only after re-authentication, and it no longer signs in', async () => {
    const { id, accessToken } = await signUp(`passkey-remove-${crypto.randomUUID()}@example.com`);
    const authenticator = await addPasskey(accessToken, { password });
    const { id: passkeyId } = await stand.prisma.passkey.findFirstOrThrow({
      where: { userId: id },
    });

    const refused = await post(`/api/auth/passkeys/${passkeyId}/delete`, {}, accessToken);
    expect(refused.status).toBe(403);
    expect(await stand.prisma.passkey.count({ where: { userId: id } })).toBe(1);

    const other = await signUp(`passkey-other-${crypto.randomUUID()}@example.com`);
    const foreign = await post(
      `/api/auth/passkeys/${passkeyId}/delete`,
      { password },
      other.accessToken,
    );
    expect(foreign.status).toBe(404);

    const removed = await post(`/api/auth/passkeys/${passkeyId}/delete`, { password }, accessToken);
    expect(removed.status).toBe(200);
    expect(await stand.prisma.passkey.count({ where: { userId: id } })).toBe(0);

    const signIn = await passkeySignIn(authenticator);
    expect(signIn.status).toBe(401);
    expect(await codeOf(signIn)).toBe('auth.passkey_invalid');
  });

  it('issues no session when the passkey is removed after its signature was verified', async () => {
    const { id, accessToken } = await signUp(`passkey-race-${crypto.randomUUID()}@example.com`);
    const authenticator = await addPasskey(accessToken, { password });
    const sessionsBefore = await stand.prisma.session.count({ where: { userId: id } });

    // The owner removes the key (and would then end the other sessions) right after the
    // verification: the use and the session are one transaction, so the sign-in gets nothing.
    const issue = SessionIssuer.prototype.issueForPasskey;
    const spy = vi
      .spyOn(SessionIssuer.prototype, 'issueForPasskey')
      .mockImplementationOnce(async function (this: SessionIssuer, ...args) {
        await stand.prisma.passkey.deleteMany({ where: { userId: id } });
        return issue.apply(this, args);
      });
    try {
      const signIn = await passkeySignIn(authenticator);
      expect(signIn.status).toBe(401);
      expect(await codeOf(signIn)).toBe('auth.passkey_invalid');
    } finally {
      spy.mockRestore();
    }
    expect(await stand.prisma.session.count({ where: { userId: id } })).toBe(sessionsBefore);
  });

  it('asks an account without a password or 2FA for a recent sign-in instead', async () => {
    const { id, accessToken } = await signUp(`passkey-fresh-${crypto.randomUUID()}@example.com`);
    // As after a GitHub, Google, Apple or email-link sign-up: no usable password.
    await stand.prisma.user.update({ where: { id }, data: { passwordHash: '!' } });

    const listed = PasskeyListResponseSchema.parse(
      await (await api('/api/auth/passkeys', {}, accessToken)).json(),
    );
    expect(listed.reauthentication).toEqual({ password: false, code: false, recentSignIn: true });
    expect((await post('/api/auth/passkeys/registration-options', {}, accessToken)).status).toBe(
      200,
    );

    await stand.prisma.session.updateMany({
      where: { userId: id },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    const stale = await post('/api/auth/passkeys/registration-options', {}, accessToken);
    expect(stale.status).toBe(403);
    expect(await codeOf(stale)).toBe('auth.recent_sign_in_required');
  });
});
