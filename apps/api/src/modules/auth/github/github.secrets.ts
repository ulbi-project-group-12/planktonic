import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes, unpadded base64url: the 43 characters the ticket and state patterns expect. */
function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** The OAuth `state`: keys the server-side flow record and is echoed back by GitHub. */
export function generateState(): string {
  return generateSecret();
}

/** The browser-binding nonce: goes into the cookie the callback compares with the state record. */
export function generateNonce(): string {
  return generateSecret();
}

/** The PKCE `code_verifier` (RFC 7636: 43–128 characters; 32 random bytes give 43). */
export function generateCodeVerifier(): string {
  return generateSecret();
}

/** The one-time ticket handed to the web app in the redirect fragment. */
export function generateTicket(): string {
  return generateSecret();
}

/**
 * The PKCE `code_challenge` of the S256 method: base64url of the verifier's sha256, without
 * padding. Only this value travels in the authorization URL; the verifier itself never leaves
 * the server until the token exchange.
 */
export function s256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export const OAUTH_NONCE_COOKIE_NAME = 'oauth_github_nonce';
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/**
 * The browser-binding cookie. `SameSite=Lax` is the point: it must ride the top-level GET
 * navigation back from GitHub, which `SameSite=Strict` (the refresh cookie's) would refuse.
 * httpOnly and scoped to the auth routes like the refresh cookie.
 */
export function oauthNonceCookieValue(nonce: string, secure: boolean): string {
  const parts = [
    `${OAUTH_NONCE_COOKIE_NAME}=${encodeURIComponent(nonce)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth',
    `Max-Age=${String(OAUTH_STATE_TTL_SECONDS)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearOauthNonceCookie(secure: boolean): string {
  const parts = [
    `${OAUTH_NONCE_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function parseOauthNonceCookie(cookieHeader?: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === OAUTH_NONCE_COOKIE_NAME) {
      const value = rest.join('=');
      if (!value) return undefined;
      try {
        return decodeURIComponent(value);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
