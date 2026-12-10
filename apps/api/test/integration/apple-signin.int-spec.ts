// Sign in with Apple (UL-522) on real Postgres and Redis. Apple is replaced by its signing key and
// its token endpoints: identity tokens are real ES256 JWTs signed with a local key the verifier is
// pointed at (signature, issuer, audience and expiry checks all run), and the code exchange and
// revocation are stubbed at the client. Covers the new account with the shared name, the hashed
// nonce of the apps, a private relay address, linking by a verified address, the encrypted
// refresh token and its revocation.
import { AppleNonceResponseSchema, LoginResponseSchema } from '@app/contracts';
import { createHash } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AppleIdentityTokenVerifier } from '../../src/modules/auth/apple/apple-identity-token.verifier.js';
import { AppleAuthClient } from '../../src/modules/auth/apple/apple.client.js';
import { AppleSignInService } from '../../src/modules/auth/apple/apple.service.js';
import { useStand } from './support/stand.js';

const BUNDLE = 'app.planktonic.ios';
const DEFAULT_SUB = '001234.grace.0001';
let privateKey: CryptoKey;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'a1' }] });
});

const exchangeCode = vi.spyOn(AppleAuthClient.prototype, 'exchangeCode');
const revoke = vi.spyOn(AppleAuthClient.prototype, 'revoke');
const spies = [
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'audiences').mockReturnValue([BUNDLE]),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'servicesId').mockReturnValue(null),
  // `keys` is protected; the spy reaches it through the prototype like any method.
  vi
    .spyOn(
      AppleIdentityTokenVerifier.prototype as unknown as { keys: () => JWTVerifyGetKey },
      'keys',
    )
    .mockImplementation(() => keys),
  exchangeCode,
  revoke,
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});
beforeEach(() => {
  // Apple answers a code with the `sub` of its authorization; the test codes carry it (`c.<sub>`).
  exchangeCode.mockReset().mockImplementation((code) =>
    Promise.resolve({
      kind: 'exchanged',
      refreshToken: 'apple-refresh-token',
      sub: code.slice('c.'.length),
    }),
  );
  revoke.mockReset().mockResolvedValue('revoked');
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const jwt = new JwtService();
const native = { 'x-client': 'ios', 'x-app-version': '1.0.0' };

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A nonce from the api, in the form the iOS app hands Apple: its SHA-256 as hex. */
async function hashedNonce(): Promise<string> {
  const response = await post('/auth/apple/nonce', {});
  expect(response.status).toBe(200);
  const { nonce } = AppleNonceResponseSchema.parse(await response.json());
  return createHash('sha256').update(nonce).digest('hex');
}

function identityToken(claims: {
  nonce: string;
  sub?: string;
  email?: string;
  privateRelay?: boolean;
}) {
  return new SignJWT({
    email: claims.email ?? 'grace@example.com',
    email_verified: 'true',
    is_private_email: claims.privateRelay ? 'true' : 'false',
    nonce: claims.nonce,
    nonce_supported: true,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'a1' })
    .setSubject(claims.sub ?? DEFAULT_SUB)
    .setIssuer('https://appleid.apple.com')
    .setAudience(BUNDLE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

async function signIn(claims: Parameters<typeof identityToken>[0], name?: object) {
  return post(
    '/auth/apple',
    {
      identityToken: await identityToken(claims),
      authorizationCode: `c.${claims.sub ?? DEFAULT_SUB}`,
      ...(name ? { name } : {}),
    },
    native,
  );
}

it('creates the account named as Apple shared it and keeps the refresh token encrypted', async () => {
  const response = await signIn(
    { nonce: await hashedNonce() },
    { givenName: 'Grace', familyName: 'Hopper' },
  );

  expect(response.status).toBe(200);
  const body = LoginResponseSchema.parse(await response.json());
  expect(body.refreshToken).toBeTruthy();
  const { sub } = jwt.decode<{ sub: string }>(body.accessToken);
  expect(await stand.prisma.user.findUniqueOrThrow({ where: { id: sub } })).toMatchObject({
    email: 'grace@example.com',
    name: 'Grace Hopper',
  });
  expect(
    await stand.prisma.externalAccount.findFirstOrThrow({ where: { userId: sub } }),
  ).toMatchObject({ provider: 'apple', providerAccountId: '001234.grace.0001' });
  expect(exchangeCode).toHaveBeenCalledWith(`c.${DEFAULT_SUB}`, BUNDLE, null);
  const stored = await stand.prisma.appleRefreshToken.findFirstOrThrow({ where: { userId: sub } });
  expect(stored.clientId).toBe(BUNDLE);
  expect(stored.tokenEncrypted).not.toContain('apple-refresh-token');
});

it('refuses a replayed token and a nonce the api never issued', async () => {
  const nonce = await hashedNonce();
  expect((await signIn({ nonce, sub: 'replay-sub', email: 'r@example.com' })).status).toBe(200);
  const replay = await signIn({ nonce, sub: 'replay-sub', email: 'r@example.com' });
  expect(replay.status).toBe(401);
  expect(await replay.json()).toMatchObject({ code: 'auth.external_token_invalid' });

  const forged = await signIn({ nonce: 'f'.repeat(64), sub: 'forged-sub' });
  expect(forged.status).toBe(401);
});

it('signs in with a private relay address, and the link survives a later address', async () => {
  const relay = 'x7k2abc@privaterelay.appleid.com';
  const first = await signIn({
    nonce: await hashedNonce(),
    sub: 'relay-sub',
    email: relay,
    privateRelay: true,
  });
  expect(first.status).toBe(200);
  const { sub } = jwt.decode<{ sub: string }>(
    LoginResponseSchema.parse(await first.json()).accessToken,
  );
  expect((await stand.prisma.user.findUniqueOrThrow({ where: { id: sub } })).email).toBe(relay);

  const again = await signIn({
    nonce: await hashedNonce(),
    sub: 'relay-sub',
    email: 'real@example.com',
  });
  expect(again.status).toBe(200);
  expect(
    jwt.decode<{ sub: string }>(LoginResponseSchema.parse(await again.json()).accessToken).sub,
  ).toBe(sub);
});

it('links a verified local account and refuses an unverified one', async () => {
  const verified = await stand.prisma.user.create({
    data: { name: 'Ada', email: 'ada@example.com', passwordHash: '!', emailVerifiedAt: new Date() },
  });
  await stand.prisma.user.create({
    data: { name: 'Eve', email: 'eve@example.com', passwordHash: '!' },
  });

  const linked = await signIn({
    nonce: await hashedNonce(),
    sub: 'ada-sub',
    email: 'ada@example.com',
  });
  expect(linked.status).toBe(200);
  expect(
    jwt.decode<{ sub: string }>(LoginResponseSchema.parse(await linked.json()).accessToken).sub,
  ).toBe(verified.id);

  const hijack = await signIn({
    nonce: await hashedNonce(),
    sub: 'eve-sub',
    email: 'eve@example.com',
  });
  expect(hijack.status).toBe(403);
  expect(await hijack.json()).toMatchObject({ code: 'auth.external_email_unverified' });
});

it('revokes the stored authorization for the account deletion and forgets the token', async () => {
  const response = await signIn({
    nonce: await hashedNonce(),
    sub: 'revoke-sub',
    email: 'gone@example.com',
  });
  const { sub } = jwt.decode<{ sub: string }>(
    LoginResponseSchema.parse(await response.json()).accessToken,
  );

  const report = await stand.apps[0]!.get(AppleSignInService).revokeForUser(sub);

  expect(report).toEqual({ revoked: 1, failed: 0, unrecorded: false });
  expect(revoke).toHaveBeenCalledWith('apple-refresh-token', BUNDLE);
  expect(await stand.prisma.appleRefreshToken.count({ where: { userId: sub } })).toBe(0);
});

it('refuses a code Apple rejects, and signs in without a token when Apple is down', async () => {
  exchangeCode.mockResolvedValueOnce({ kind: 'rejected' });
  const rejected = await signIn({
    nonce: await hashedNonce(),
    sub: 'nocode-sub',
    email: 'nc@example.com',
  });
  expect(rejected.status).toBe(401);
  expect(await stand.prisma.user.count({ where: { email: 'nc@example.com' } })).toBe(0);

  exchangeCode.mockResolvedValueOnce({ kind: 'unavailable', reason: 'HTTP 502' });
  const down = await signIn({
    nonce: await hashedNonce(),
    sub: 'nocode-sub',
    email: 'nc@example.com',
  });
  expect(down.status).toBe(200);
  const { sub } = jwt.decode<{ sub: string }>(
    LoginResponseSchema.parse(await down.json()).accessToken,
  );
  expect(await stand.prisma.appleRefreshToken.count({ where: { userId: sub } })).toBe(0);
  expect(await stand.apps[0]!.get(AppleSignInService).revokeForUser(sub)).toEqual({
    revoked: 0,
    failed: 0,
    unrecorded: true,
  });
});
