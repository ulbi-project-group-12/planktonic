import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppleIdentityTokenVerifier } from './apple-identity-token.verifier.js';

const BUNDLE = 'app.planktonic.ios';
const SERVICES = 'app.planktonic.web';
const NONCE_HASH = 'a'.repeat(64);

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let apple: KeyPair;
let stranger: KeyPair;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  apple = await generateKeyPair('ES256');
  stranger = await generateKeyPair('ES256');
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(apple.publicKey)), kid: 'a1', alg: 'ES256' }],
  });
});

class TestVerifier extends AppleIdentityTokenVerifier {
  protected override keys(): JWTVerifyGetKey {
    return keys;
  }
}

function verifier(config: { BUNDLE?: string; SERVICES?: string } = { BUNDLE, SERVICES }) {
  const values: Record<string, string | undefined> = {
    APPLE_SIGNIN_BUNDLE_ID: config.BUNDLE,
    APPLE_SIGNIN_SERVICES_ID: config.SERVICES,
  };
  return new TestVerifier({ get: (key: string) => values[key] } as never);
}

function token(
  claims: Record<string, unknown> = {},
  options: { key?: KeyPair; aud?: string; iss?: string; exp?: string } = {},
) {
  return new SignJWT({
    email: 'ada@example.com',
    email_verified: 'true',
    nonce: NONCE_HASH,
    nonce_supported: true,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'a1' })
    .setSubject('001234.abcdef.1234')
    .setIssuer(options.iss ?? 'https://appleid.apple.com')
    .setAudience(options.aud ?? BUNDLE)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m')
    .sign((options.key ?? apple).privateKey);
}

describe('AppleIdentityTokenVerifier', () => {
  it('reads the identity of a valid token for the iOS app or the Services ID', async () => {
    expect(await verifier().verify(await token())).toEqual({
      sub: '001234.abcdef.1234',
      audience: BUNDLE,
      verifiedEmail: 'ada@example.com',
      privateRelay: false,
      nonce: NONCE_HASH,
    });
    expect((await verifier().verify(await token({}, { aud: SERVICES })))?.audience).toBe(SERVICES);
  });

  it('accepts a private relay address as a verified one', async () => {
    const identity = await verifier().verify(
      await token({
        email: 'X7k2@privaterelay.appleid.com',
        email_verified: undefined,
        is_private_email: 'true',
      }),
    );
    expect(identity).toMatchObject({
      verifiedEmail: 'x7k2@privaterelay.appleid.com',
      privateRelay: true,
    });
  });

  it('keeps an unverified address out and lets a token without one through', async () => {
    expect((await verifier().verify(await token({ email_verified: false })))?.verifiedEmail).toBe(
      null,
    );
    expect(
      (await verifier().verify(await token({ email: undefined, email_verified: undefined })))
        ?.verifiedEmail,
    ).toBeNull();
  });

  it.each([
    ['another audience', { aud: 'someone-else' }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['another signing key', { key: 'stranger' }],
    ['an expired token', { exp: '-1m' }],
  ])('refuses %s', async (_name, options) => {
    const signed = await token(
      {},
      { ...options, key: (options as { key?: string }).key === 'stranger' ? stranger : apple },
    );
    expect(await verifier().verify(signed)).toBeNull();
  });

  it('refuses an RS256 token even from a matching key id', async () => {
    const rsa = await generateKeyPair('RS256');
    const signed = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'a1' })
      .setSubject('x')
      .setIssuer('https://appleid.apple.com')
      .setAudience(BUNDLE)
      .setExpirationTime('5m')
      .sign(rsa.privateKey);
    expect(await verifier().verify(signed)).toBeNull();
  });

  it('refuses garbage and accepts nothing when unconfigured', async () => {
    expect(await verifier().verify('not.a.jwt')).toBeNull();
    expect(verifier({}).isConfigured()).toBe(false);
    expect(verifier({ SERVICES }).audiences()).toEqual([SERVICES]);
    expect(verifier({ BUNDLE }).servicesId()).toBeNull();
  });
});
