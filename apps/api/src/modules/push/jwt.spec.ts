import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signJwt } from './jwt.js';

function parts(jwt: string) {
  const [header, claims, signature] = jwt.split('.') as [string, string, string];
  return {
    input: `${header}.${claims}`,
    header: JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>,
    signature: Buffer.from(signature, 'base64url'),
  };
}

describe('signJwt', () => {
  it('signs ES256 with a raw 64-byte r||s signature that the public key verifies', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwt = signJwt('ES256', privateKey, { kid: 'ABC123DEFG' }, { iss: 'TEAM123456', iat: 1 });
    const { input, header, claims, signature } = parts(jwt);

    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'ABC123DEFG' });
    expect(claims).toEqual({ iss: 'TEAM123456', iat: 1 });
    expect(signature).toHaveLength(64);
    expect(
      verify(
        'sha256',
        Buffer.from(input),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      ),
    ).toBe(true);
  });

  it('signs RS256 from a PEM string', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const jwt = signJwt('RS256', pem, {}, { iss: 'svc@example.iam.gserviceaccount.com' });
    const { input, header, signature } = parts(jwt);

    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(verify('sha256', Buffer.from(input), publicKey, signature)).toBe(true);
  });
});
