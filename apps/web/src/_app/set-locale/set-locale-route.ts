import { type NextRequest, NextResponse } from 'next/server';
import {
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  parseLocale,
  PROFILE_LOCALE_COOKIE,
  safeReturnTo,
} from '@/shared/i18n';
import { getRequestOrigin } from '@/shared/lib';

function isHttps(request: NextRequest): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return forwarded === 'https' || request.nextUrl.protocol === 'https:';
}

/**
 * `GET /set-locale?locale=en&returnTo=/path` — the language switcher's target (UL-450). Stores
 * the choice in a cookie for a year and sends the visitor back with a 303. The return path
 * must be a same-site path (no open redirect); an unknown locale changes nothing. Behind the
 * edge the request's own URL is the internal 127.0.0.1:3000, so the redirect is built on the
 * public origin (Host + X-Forwarded-Proto).
 *
 * A choice made here also drops the mirror of a saved profile language (UL-451), which would
 * otherwise outrank it: on a page without the session (the landing) the switcher cannot save to
 * the profile, and a click must still change the language. Inside the app the profile form saves
 * the language instead, and the app mirrors the profile again when it next loads it.
 */
export function setLocaleRoute(request: NextRequest): NextResponse {
  const { searchParams } = request.nextUrl;
  const locale = parseLocale(searchParams.get('locale'));
  const target = new URL(
    safeReturnTo(searchParams.get('returnTo')),
    getRequestOrigin(request.headers),
  );
  const response = NextResponse.redirect(target, 303);
  response.headers.set('Cache-Control', 'no-store');
  if (locale !== undefined) {
    response.cookies.set(LOCALE_COOKIE, locale, {
      path: '/',
      maxAge: LOCALE_COOKIE_MAX_AGE,
      sameSite: 'lax',
      secure: isHttps(request),
    });
    if (request.cookies.has(PROFILE_LOCALE_COOKIE)) {
      response.cookies.set(PROFILE_LOCALE_COOKIE, '', { path: '/', maxAge: 0 });
    }
  }
  return response;
}
