import type { Locale } from './config';

/** The route that stores a language choice (app/set-locale/route.ts). */
export const SET_LOCALE_PATH = '/set-locale';

/**
 * The address a language-switch link points to: the route sets the cookie and sends the
 * visitor back to `returnTo` (a same-site path). A plain link, so switching works without JS.
 */
export function setLocaleHref(locale: Locale, returnTo = '/'): string {
  return `${SET_LOCALE_PATH}?${new URLSearchParams({ locale, returnTo }).toString()}`;
}

// Any origin works: it only has to differ from every real one.
const SITE_ORIGIN = 'http://in-app.invalid';

/** One pass of the URL parser: the normalised path, or `undefined` for another site. */
function parseSameSite(value: string): string | undefined {
  if (!value.startsWith('/')) return undefined;
  try {
    const url = new URL(value, SITE_ORIGIN);
    return url.origin === SITE_ORIGIN ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Only a same-site absolute path may be a redirect target; anything else goes home. Parsed as the
 * redirect will parse it: the parser drops tabs and line breaks and reads `\\` as `/`. The route
 * parses the result once more, so it must survive a second pass unchanged (`/a/..//host`).
 */
export function safeReturnTo(value: string | null | undefined): string {
  const path = value ? parseSameSite(value) : undefined;
  return path !== undefined && parseSameSite(path) === path ? path : '/';
}
