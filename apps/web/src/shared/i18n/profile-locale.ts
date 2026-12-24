import { LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, type Locale, PROFILE_LOCALE_COOKIE } from './config';

/** One cookie's value in this browser, or undefined (also on the server, where there is none). */
export function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  for (const part of document.cookie.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

/** A cookie the server reads on the next request, for this host only. */
export function writeCookie(name: string, value: string, maxAge: number): void {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${String(maxAge)}; SameSite=Lax${secure}`;
}

/**
 * Mirrors the signed-in user's saved language (UL-451) into cookies the server reads: the profile
 * cookie, which comes first in `resolveLocale`, and the switcher's cookie, so the next page after
 * sign-out stays in the same language. Returns whether anything changed.
 */
export function rememberProfileLocale(locale: Locale): boolean {
  if (readCookie(PROFILE_LOCALE_COOKIE) === locale && readCookie(LOCALE_COOKIE) === locale) {
    return false;
  }
  writeCookie(PROFILE_LOCALE_COOKIE, locale, LOCALE_COOKIE_MAX_AGE);
  writeCookie(LOCALE_COOKIE, locale, LOCALE_COOKIE_MAX_AGE);
  return true;
}

/**
 * A guest's explicit language choice. The profile mirror is dropped as in `/set-locale`:
 * otherwise a previously mirrored account language would outrank the choice just made here.
 */
export function rememberVisitorLocale(locale: Locale): void {
  writeCookie(LOCALE_COOKIE, locale, LOCALE_COOKIE_MAX_AGE);
  if (readCookie(PROFILE_LOCALE_COOKIE) !== undefined) writeCookie(PROFILE_LOCALE_COOKIE, '', 0);
}

/** Sign-out, or an account without a saved language: the visitor's own choice applies again. */
export function forgetProfileLocale(): void {
  if (readCookie(PROFILE_LOCALE_COOKIE) !== undefined) writeCookie(PROFILE_LOCALE_COOKIE, '', 0);
}
