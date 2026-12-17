// Sign-in with Google (UL-526) on real Postgres and Redis. Google is replaced only by its key:
// tokens are real RS256 JWTs signed with a local key the verifier is pointed at, so signature,
// issuer, audience and expiry checks all run. Covers the new account, the native body token, the
// single-use nonce, linking by a verified address, the pre-hijacking refusal and the second factor.
import {
  ExternalNonceResponseSchema,
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { GoogleIdTokenVerifier } from '../../src/modules/auth/google/google-id-token.verifier.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { useStand } from './support/stand.js';

const WEB_CLIENT = 'web-client.apps.googleusercontent.com';
let privateKey: CryptoKey;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1' }] });
});

const spies = [
  vi.spyOn(GoogleIdTokenVerifier.prototype, 'audiences').mockReturnValue([WEB_CLIENT]),
  // `keys` is protected; the spy reaches it through the prototype like any method.
  vi
    .spyOn(GoogleIdTokenVerifier.prototype as unknown as { keys: () => JWTVerifyGetKey }, 'keys')
    .mockImplementation(() => keys),
  vi.spyOn(PasswordBreachService.prototype, 'isBlocked').mockResolvedValue(false),
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const jwt = new JwtService();
const native = { 'x-client': 'ios', 'x-app-version': '1.0.0' };

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  token?: string,
) {
  return fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function nonce(): Promise<string> {
  const response = await post('/auth/google/nonce', {});
  expect(response.status).toBe(200);
  return ExternalNonceResponseSchema.parse(await response.json()).nonce;
}

function idToken(claims: { nonce: string; sub?: string; email?: string; verified?: boolean }) {
  return new SignJWT({
    email: claims.email ?? 'grace@example.com',
    email_verified: claims.verified ?? true,
    name: 'Grace Hopper',
    nonce: claims.nonce,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setSubject(claims.sub ?? '109876543210')
    .setIssuer('https://accounts.google.com')
    .setAudience(WEB_CLIENT)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

it('creates the account on the web, with the refresh token in the cookie', async () => {
  const response = await post('/auth/google', { idToken: await idToken({ nonce: await nonce() }) });

  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toContain('refresh_token=');
  const body = LoginResponseSchema.parse(await response.json());
  expect(body.refreshToken).toBeUndefined();
  const { sub } = jwt.decode<{ sub: string }>(body.accessToken);
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: sub } });
  expect(user).toMatchObject({ email: 'grace@example.com', name: 'Grace Hopper' });
  expect(user.emailVerifiedAt).not.toBeNull();
  const link = await stand.prisma.externalAccount.findFirstOrThrow({ where: { userId: sub } });
  expect(link).toMatchObject({ provider: 'google', providerAccountId: '109876543210' });
});

it('gives a native app the refresh token in the body, and the link signs in again', async () => {
  const first = await post(
    '/auth/google',
    { idToken: await idToken({ nonce: await nonce() }) },
    native,
  );
  expect(first.status).toBe(200);
  expect(first.headers.get('set-cookie')).toBeNull();
  const body = LoginResponseSchema.parse(await first.json());
  expect(body.refreshToken).toBeTruthy();
  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(body.accessToken);
  expect((await stand.prisma.session.findUniqueOrThrow({ where: { id: sid } })).client).toBe('IOS');

  // The address changed at Google since: the link, not the email, names the account.
  const again = await post(
    '/auth/google',
    { idToken: await idToken({ nonce: await nonce(), email: 'other@example.com' }) },
    native,
  );
  expect(again.status).toBe(200);
  const repeat = LoginResponseSchema.parse(await again.json());
  expect(jwt.decode<{ sub: string }>(repeat.accessToken).sub).toBe(sub);
  expect(await stand.prisma.user.count({ where: { email: 'other@example.com' } })).toBe(0);
});

it('refuses a replayed token and a nonce the api never issued', async () => {
  const token = await idToken({ nonce: await nonce() });
  expect((await post('/auth/google', { idToken: token })).status).toBe(200);

  const replay = await post('/auth/google', { idToken: token });
  expect(replay.status).toBe(401);
  expect(await replay.json()).toMatchObject({ code: 'auth.external_token_invalid' });

  const forged = await post('/auth/google', { idToken: await idToken({ nonce: 'x'.repeat(43) }) });
  expect(forged.status).toBe(401);
});

it('links a verified local account and refuses an unverified one', async () => {
  const verified = await stand.prisma.user.create({
    data: { name: 'Ada', email: 'ada@example.com', passwordHash: '!', emailVerifiedAt: new Date() },
  });
  await stand.prisma.user.create({
    data: { name: 'Eve', email: 'eve@example.com', passwordHash: '!' },
  });

  const linked = await post('/auth/google', {
    idToken: await idToken({ nonce: await nonce(), sub: 'ada-sub', email: 'ada@example.com' }),
  });
  expect(linked.status).toBe(200);
  const { sub } = jwt.decode<{ sub: string }>(
    LoginResponseSchema.parse(await linked.json()).accessToken,
  );
  expect(sub).toBe(verified.id);

  const hijack = await post('/auth/google', {
    idToken: await idToken({ nonce: await nonce(), sub: 'eve-sub', email: 'eve@example.com' }),
  });
  expect(hijack.status).toBe(403);
  expect(await hijack.json()).toMatchObject({ code: 'auth.external_email_unverified' });
  expect(
    await stand.prisma.externalAccount.count({ where: { providerAccountId: 'eve-sub' } }),
  ).toBe(0);
});

it('asks an account with two-factor authentication for its code, then signs it in', async () => {
  // Two-factor setup needs a password: a password account, later reached through Google by its
  // verified address.
  const email = 'totp@example.com';
  const password = 'google-two-factor-passphrase';
  const registered = await post('/auth/register', {
    name: 'Tess',
    email,
    password,
    confirmPassword: password,
  });
  expect(registered.status).toBe(201);
  await stand.prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
  const login = await post('/auth/login', { email, password });
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  expect((await post('/auth/reauth', { password }, {}, accessToken)).status).toBe(200);
  const setup = TwoFactorSetupStartResponseSchema.parse(
    await (await post('/auth/two-factor/setup', {}, {}, accessToken)).json(),
  );
  const step = Math.floor(Date.now() / 1000 / 30);
  const confirmed = await post(
    '/auth/two-factor/confirm',
    { code: totpAt(setup.secret, step) },
    {},
    accessToken,
  );
  expect(confirmed.status).toBe(200);

  const challenged = await post('/auth/google', {
    idToken: await idToken({ nonce: await nonce(), sub: 'tess-sub', email }),
  });
  expect(challenged.status).toBe(401);
  const { twoFactorTicket } = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());

  // The confirmation spent this step's code; the login takes the next one (inside the window).
  const completed = await post('/auth/login/two-factor', {
    ticket: twoFactorTicket,
    code: totpAt(setup.secret, step + 1),
  });
  expect(completed.status).toBe(200);
  const session = LoginResponseSchema.parse(await completed.json());
  const user = await stand.prisma.user.findFirstOrThrow({ where: { email } });
  expect(jwt.decode<{ sub: string }>(session.accessToken).sub).toBe(user.id);
});
