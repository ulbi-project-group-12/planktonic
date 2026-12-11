import {
  errors,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
  SignJWT,
} from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { GoogleIdTokenVerifier } from './google-id-token.verifier.js';

const WEB = 'web-client.apps.googleusercontent.com';
const IOS = 'ios-client.apps.googleusercontent.com';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let google: KeyPair;
let stranger: KeyPair;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  google = await generateKeyPair('RS256');
  stranger = await generateKeyPair('RS256');
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(google.publicKey)), kid: 'g1', alg: 'RS256' }],
  });
});

class TestVerifier extends GoogleIdTokenVerifier {
  protected override keys(): JWTVerifyGetKey {
    return keys;
  }
}

function verifier(config: Record<string, string | undefined> = { WEB, IOS }) {
  const values: Record<string, string | undefined> = {
    GOOGLE_OAUTH_WEB_CLIENT_ID: config.WEB,
    GOOGLE_OAUTH_IOS_CLIENT_ID: config.IOS,
  };
  return new TestVerifier({ get: (key: string) => values[key] } as never);
}

function token(
  claims: Record<string, unknown> = {},
  options: { key?: KeyPair; aud?: string; iss?: string; exp?: string } = {},
) {
  return new SignJWT({
    email: 'ada@example.com',
    email_verified: true,
    name: 'Ada',
    nonce: 'n'.repeat(43),
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'g1' })
    .setSubject('1234567890')
    .setIssuer(options.iss ?? 'https://accounts.google.com')
    .setAudience(options.aud ?? WEB)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m')
    .sign((options.key ?? google).privateKey);
}

describe('GoogleIdTokenVerifier', () => {
  it('reads the identity of a valid token for the web or the iOS client', async () => {
    const identity = await verifier().verify(await token());
    expect(identity).toEqual({
      sub: '1234567890',
      verifiedEmail: 'ada@example.com',
      name: 'Ada',
      nonce: 'n'.repeat(43),
    });
    expect(await verifier().verify(await token({}, { aud: IOS }))).not.toBeNull();
    expect(await verifier().verify(await token({}, { iss: 'accounts.google.com' }))).not.toBeNull();
  });

  it('keeps an unverified address out of the identity', async () => {
    expect((await verifier().verify(await token({ email_verified: false })))?.verifiedEmail).toBe(
      null,
    );
    expect((await verifier().verify(await token({ email_verified: 'true' })))?.verifiedEmail).toBe(
      'ada@example.com',
    );
  });

  it.each([
    ['another audience', { aud: 'someone-else' }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['another signing key', { key: 'stranger' }],
    ['an expired token', { exp: '-1m' }],
  ])('refuses %s', async (_name, options) => {
    const signed = await token(
      {},
      {
        ...options,
        key: (options as { key?: string }).key === 'stranger' ? stranger : google,
      },
    );
    expect(await verifier().verify(signed)).toBeNull();
  });

  it('refuses garbage and accepts nothing when unconfigured', async () => {
    expect(await verifier().verify('not.a.jwt')).toBeNull();
    const none = verifier({});
    expect(none.isConfigured()).toBe(false);
    expect(verifier({ WEB }).audiences()).toEqual([WEB]);
  });

  it('answers 503, not an invalid token, when Google’s keys cannot be fetched', async () => {
    class Unreachable extends GoogleIdTokenVerifier {
      protected override keys(): JWTVerifyGetKey {
        return () => Promise.reject(new errors.JOSEError('Expected 200 OK from the JWKS endpoint'));
      }
    }
    const unreachable = new Unreachable({
      get: (key: string) => (key === 'GOOGLE_OAUTH_WEB_CLIENT_ID' ? WEB : undefined),
    } as never);
    await expect(unreachable.verify(await token())).rejects.toMatchObject({
      response: { code: 'auth.external_unavailable' },
    });
  });
});
