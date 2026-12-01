import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** 32 random bytes, unpadded base64url: the 43 characters EMAIL_LINK_TOKEN_PATTERN expects. */
export function generateLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Uniform over 000000..999999. */
export function generateLinkCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** What the table stores for a token: its sha256, hex. The token has 256 bits; no salt needed. */
export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * What the table stores for a code: HMAC-SHA256 of `<link id>:<code>` under a key derived from
 * the refresh-token secret (domain-separated). A database dump alone cannot brute-force the 10^6
 * codes, and a code only fits its own link.
 */
export function hashLinkCode(secret: string, linkId: string, code: string): string {
  const key = createHash('sha256').update(`sign-in-link-code:${secret}`).digest();
  return createHmac('sha256', key).update(`${linkId}:${code}`).digest('hex');
}

/** Constant-time comparison of two hex digests of equal length. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
