import { createHash, createHmac } from 'node:crypto';

export {
  digestsEqual,
  generateLinkCode as generateReauthCode,
} from '../email-link/email-link.secrets.js';

/**
 * What the session row stores for an emailed re-authentication code: HMAC-SHA256 of
 * `<session id>:<code>` under a key derived from the refresh-token secret, domain-separated from
 * the sign-in codes. A database dump alone cannot brute-force the 10^6 codes, and a code only fits
 * the session that asked for it.
 */
export function hashReauthCode(secret: string, sessionId: string, code: string): string {
  const key = createHash('sha256').update(`reauth-code:${secret}`).digest();
  return createHmac('sha256', key).update(`${sessionId}:${code}`).digest('hex');
}
