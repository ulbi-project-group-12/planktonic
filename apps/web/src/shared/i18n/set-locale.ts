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

/** Only a same-site absolute path may be a redirect target; anything else goes home. */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  return value;
}
