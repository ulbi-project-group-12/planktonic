import { createPrivateKey, type KeyObject, sign } from 'node:crypto';

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/**
 * A compact JWS (UL-497) with node:crypto only: ES256 for the APNs provider token, RS256 for the
 * Google service-account assertion. ES256 signatures are the raw `r || s` pair (`ieee-p1363`), not
 * DER, as RFC 7518 §3.4 requires.
 */
export function signJwt(
  algorithm: 'ES256' | 'RS256',
  key: KeyObject | string,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  const input = `${base64url(JSON.stringify({ alg: algorithm, typ: 'JWT', ...header }))}.${base64url(
    JSON.stringify(claims),
  )}`;
  const privateKey = typeof key === 'string' ? createPrivateKey(key) : key;
  const signature =
    algorithm === 'ES256'
      ? sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      : sign('sha256', Buffer.from(input), privateKey);
  return `${input}.${base64url(signature)}`;
}
