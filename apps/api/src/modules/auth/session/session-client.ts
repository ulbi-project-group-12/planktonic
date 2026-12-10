import type { MobilePlatform } from '@app/contracts';
import type { SessionClient as SessionClientColumn } from '../../../generated/prisma/enums.js';
import { clientPlatform, type RequestHeaders } from '../../../core/client/client-platform.js';

/** The values of `sessions.client`; `satisfies` keeps them in step with the Prisma enum. */
export const SessionClient = {
  WEB: 'WEB',
  IOS: 'IOS',
  ANDROID: 'ANDROID',
} as const satisfies { [K in SessionClientColumn]: K };
export type SessionClient = SessionClientColumn;

/**
 * The client a new session is issued to (UL-492), from the request's `X-Client` through the shared
 * `clientPlatform`: `WEB` without the header, else the native platform. A native session gets its
 * refresh token in the response body and the short retry window on refresh; a web session keeps
 * the cookie and no window.
 */
export function sessionClientOf(platform: MobilePlatform | null): SessionClient {
  if (platform === 'ios') return SessionClient.IOS;
  if (platform === 'android') return SessionClient.ANDROID;
  return SessionClient.WEB;
}

export function requestSessionClient(headers: RequestHeaders): SessionClient {
  return sessionClientOf(clientPlatform(headers));
}
