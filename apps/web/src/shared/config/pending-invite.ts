import { PRODUCT_SLUG } from '@app/config/product';

/**
 * The workspace invitation a visitor opened, kept until it is accepted (UL-477).
 *
 * The link carries the token in the fragment (`/invite#<token>`), which a browser never sends to a
 * server. The invite layout moves it from there into this browser's local storage before anything
 * else runs and drops it from the address bar, so every later request — the page itself, the
 * login screen's `next=/invite`, the GitHub sign-in start, an email confirmation opened in another
 * tab — names the bare `/invite` page and no proxy log ever sees the token. The page sends it to
 * the api only in a request body.
 */

/** The local-storage key; exported for tests, which must not spell the name. */
export const PENDING_INVITE_KEY = `__${PRODUCT_SLUG}_pending_invite`;

// An admin can let invitations live up to 30 days; this browser, which may be a shared one, keeps
// the right to join for a day. After that the person opens the link again.
const MAX_AGE_MS = 24 * 60 * 60 * 1_000;
// Tokens are base64url today; anything else in a fragment is not an invitation.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

/**
 * Until this moment the old link format `/invite/<token>` still opens the invitation. That
 * request has already put the token in the proxy logs, so the format is only kept long enough for
 * links sent before UL-477 shipped to expire (24 hours); after it, the address is a 404 and the
 * `invite/[token]` route can be deleted together with this constant.
 */
export const LEGACY_INVITE_LINKS_UNTIL = Date.parse('2027-02-01T00:00:00Z');

export function legacyInviteLinksAccepted(now = Date.now()): boolean {
  return now < LEGACY_INVITE_LINKS_UNTIL;
}

interface StoredInvite {
  token: string;
  savedAt: number;
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

export function savePendingInvite(token: string, now = Date.now()): void {
  if (!isToken(token)) return;
  try {
    localStorage.setItem(PENDING_INVITE_KEY, JSON.stringify({ token, savedAt: now }));
  } catch {
    // Storage can be unavailable in private mode: the page then says the link is missing.
  }
}

export function readPendingInvite(now = Date.now()): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(localStorage.getItem(PENDING_INVITE_KEY) ?? 'null');
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const stored = parsed as Partial<StoredInvite>;
  if (!isToken(stored.token) || typeof stored.savedAt !== 'number') return undefined;
  if (now - stored.savedAt > MAX_AGE_MS || stored.savedAt > now + MAX_AGE_MS) {
    clearPendingInvite();
    return undefined;
  }
  return stored.token;
}

/**
 * Forgets the kept invitation. With `token`, only when that is still the one kept: another tab
 * may have stored a newer link meanwhile, and finishing the old one must not drop it.
 */
export function clearPendingInvite(token?: string): void {
  if (token !== undefined && readPendingInvite() !== token) return;
  try {
    localStorage.removeItem(PENDING_INVITE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

const INVITE_PATH = '/invite';
const LEGACY_INVITE_PATH = /^\/invite\/([^/]+)\/?$/;

function decode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** Fired on `window` after a token was taken from the address, so the open page re-reads it. */
export const PENDING_INVITE_EVENT = 'pending-invite-captured';

/**
 * Moves an invitation token from the current address into storage and reports what it found.
 * `/invite#<token>` loses its fragment in place (no navigation, no request; `fragment: true`, and
 * the caller syncs its router, which still remembers the old address). The old `/invite/<token>`
 * is stored too, and the caller navigates to `/invite` (`legacy: true`). Runs before the session
 * gate can turn the address into a `next`.
 */
export function captureInviteToken(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState' | 'state'>,
  now = Date.now(),
): { legacy: boolean; fragment: boolean } {
  const legacy = LEGACY_INVITE_PATH.exec(location.pathname);
  if (legacy) {
    const token = decode(legacy[1] ?? '');
    if (legacyInviteLinksAccepted(now)) {
      // As with a fragment: the link just opened replaces a kept one, and a broken one opens none.
      clearPendingInvite();
      if (token) savePendingInvite(token, now);
    }
    return { legacy: true, fragment: false };
  }
  if (location.pathname !== INVITE_PATH || !location.hash)
    return { legacy: false, fragment: false };
  const token = decode(location.hash.replace(/^#/, ''));
  // Drop the fragment whatever it held: the token must not linger in the address bar, the
  // history, or a `next` built from the current address. The entry's state is kept: it is the
  // router's, and Back would not restore the page without it.
  history?.replaceState(history.state, '', `${location.pathname}${location.search}`);
  // The link just opened wins over an older kept one; a broken link must not open the old one.
  clearPendingInvite();
  if (token) savePendingInvite(token, now);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PENDING_INVITE_EVENT));
  return { legacy: false, fragment: true };
}
