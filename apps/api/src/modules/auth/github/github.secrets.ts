import { createHash, randomBytes } from 'node:crypto';
import {
  INVITE_START_COOKIE,
  INVITE_START_COOKIE_PATH,
  RegistrationInviteTokenSchema,
} from '@app/contracts';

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

/**
 * The nonce cookie's name carries the flow's state: two flows started in two tabs of one
 * browser keep independent bindings — a single shared name would let the second start
 * overwrite the first one's cookie, failing both callbacks. The state is base64url, which is
 * a valid cookie-name alphabet, and it is not a secret on its own (it is echoed in the
 * callback's query anyway): the secret is the nonce inside the cookie.
 */
export function oauthNonceCookieName(state: string): string {
  return `oauth_github_nonce_${state}`;
}
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/**
 * The browser-binding cookie. `SameSite=Lax` is the point: it must ride the top-level GET
 * navigation back from GitHub, which `SameSite=Strict` (the refresh cookie's) would refuse.
 * httpOnly and scoped to the auth routes like the refresh cookie.
 */
export function oauthNonceCookieValue(nonce: string, state: string, secure: boolean): string {
  const parts = [
    `${oauthNonceCookieName(state)}=${encodeURIComponent(nonce)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth',
    `Max-Age=${String(OAUTH_STATE_TTL_SECONDS)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearOauthNonceCookie(state: string, secure: boolean): string {
  const parts = [
    `${oauthNonceCookieName(state)}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function readCookie(cookieHeader: string | undefined, wanted: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === wanted) {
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

export function parseOauthNonceCookie(
  cookieHeader: string | undefined,
  state: string,
): string | undefined {
  return readCookie(cookieHeader, oauthNonceCookieName(state));
}

/** The invitation the web left for this start (UL-962); a value that is no token is none. */
export function parseInviteStartCookie(cookieHeader: string | undefined): string | undefined {
  return RegistrationInviteTokenSchema.safeParse(readCookie(cookieHeader, INVITE_START_COOKIE))
    .data;
}

export function clearInviteStartCookie(secure: boolean): string {
  const parts = [
    `${INVITE_START_COOKIE}=`,
    'SameSite=Strict',
    `Path=${INVITE_START_COOKIE_PATH}`,
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
