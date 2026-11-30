import { type NextRequest, NextResponse } from 'next/server';
import {
  getRequestOrigin,
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  LOCALE_QUERY,
  parseLocale,
  resolveLocale,
} from '@/shared/lib';

/**
 * The request header that tells the root layout the landing's language, so `<html lang>`
 * matches the page on the first byte. Only the proxy for `/` sets it; the layout accepts
 * nothing but a known locale, and any other route renders the app's Russian.
 */
export const LANDING_LOCALE_HEADER = 'x-landing-locale';

function isHttps(request: NextRequest): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return forwarded === 'https' || request.nextUrl.protocol === 'https:';
}

/**
 * The landing's language at `/` (UL-449).
 *
 * - `/?lang=en|ru` — a click on the switcher: remember the choice in a cookie for a year and
 *   send the visitor back to `/` (303) on the same public host. An unknown value changes
 *   nothing but the URL.
 * - otherwise — pick the language (cookie → `Accept-Language` → ru) and hand it to the
 *   root layout in a request header.
 */
export function landingLocaleProxy(request: NextRequest): NextResponse {
  const { searchParams } = request.nextUrl;
  if (searchParams.has(LOCALE_QUERY)) {
    const choice = parseLocale(searchParams.get(LOCALE_QUERY));
    const rest = new URLSearchParams(searchParams);
    rest.delete(LOCALE_QUERY);
    const query = rest.toString();
    // Next.js wants an absolute Location; the request's own URL carries the internal
    // 127.0.0.1:3000, so the public origin (Host + X-Forwarded-Proto) is used instead.
    const location = new URL(query === '' ? '/' : `/?${query}`, getRequestOrigin(request.headers));
    const response = NextResponse.redirect(location, 303);
    response.headers.set('Cache-Control', 'no-store');
    if (choice !== undefined) {
      response.cookies.set(LOCALE_COOKIE, choice, {
        path: '/',
        maxAge: LOCALE_COOKIE_MAX_AGE,
        sameSite: 'lax',
        secure: isHttps(request),
      });
    }
    return response;
  }

  const locale = resolveLocale({
    cookie: request.cookies.get(LOCALE_COOKIE)?.value,
    acceptLanguage: request.headers.get('accept-language'),
  });
  const headers = new Headers(request.headers);
  headers.set(LANDING_LOCALE_HEADER, locale);
  return NextResponse.next({ request: { headers } });
}
