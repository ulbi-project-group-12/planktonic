import { type SessionClient, SessionClient as Clients } from './session-client.js';
import { refreshCookieValue } from './session.cookie.js';

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * Hands a new refresh token to its client (UL-492). The web gets it as the httpOnly cookie and
 * never sees it in the body; a native app has no cookie jar it should trust, so it gets the token
 * in the body (`refreshToken`) and keeps it in the Keychain / Keystore. Every sign-in route and
 * `/auth/refresh` end here, so the two kinds of client cannot be served differently by accident.
 */
export function deliverRefreshToken(
  response: HeaderResponse,
  client: SessionClient,
  refreshToken: string,
): { refreshToken?: string } {
  if (client !== Clients.WEB) return { refreshToken };
  response.setHeader(
    'Set-Cookie',
    refreshCookieValue(refreshToken, process.env.NODE_ENV === 'production'),
  );
  return {};
}
