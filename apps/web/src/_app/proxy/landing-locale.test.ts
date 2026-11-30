import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { LANDING_LOCALE_HEADER, landingLocaleProxy } from './landing-locale';

function request(path: string, headers: Record<string, string> = {}) {
  // A real request always carries Host; the proxy builds the redirect from it.
  return new NextRequest(new URL(path, 'http://127.0.0.1:3000'), {
    headers: { host: '127.0.0.1:3000', ...headers },
  });
}

/** The request headers the proxy hands to the page, as Next.js encodes them. */
function forwardedLocale(response: Response) {
  return response.headers.get(`x-middleware-request-${LANDING_LOCALE_HEADER}`);
}

describe('landingLocaleProxy', () => {
  it('passes the browser language to the root layout', () => {
    expect(forwardedLocale(landingLocaleProxy(request('/', { 'accept-language': 'en-US' })))).toBe(
      'en',
    );
    expect(forwardedLocale(landingLocaleProxy(request('/', { 'accept-language': 'ru-RU' })))).toBe(
      'ru',
    );
  });

  it('prefers the remembered choice', () => {
    const response = landingLocaleProxy(
      request('/', { 'accept-language': 'en-US', cookie: 'locale=ru' }),
    );
    expect(forwardedLocale(response)).toBe('ru');
  });

  it('defaults to Russian', () => {
    expect(forwardedLocale(landingLocaleProxy(request('/')))).toBe('ru');
  });

  it('remembers a switch for a year and redirects back to a clean URL', () => {
    const response = landingLocaleProxy(request('/?lang=en'));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://127.0.0.1:3000/');
    const cookie = response.cookies.get('locale');
    expect(cookie).toMatchObject({ value: 'en', path: '/', sameSite: 'lax', secure: false });
    expect(cookie?.maxAge).toBe(60 * 60 * 24 * 365);
  });

  it('keeps other query parameters and marks the cookie Secure behind https', () => {
    const response = landingLocaleProxy(
      request('/?utm_source=x&lang=ru', {
        host: 'app.example.com',
        'x-forwarded-proto': 'https',
      }),
    );

    expect(response.headers.get('location')).toBe('https://app.example.com/?utm_source=x');
    expect(response.cookies.get('locale')).toMatchObject({ value: 'ru', secure: true });
  });

  it('ignores an unknown language but still cleans the URL', () => {
    const response = landingLocaleProxy(request('/?lang=de'));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://127.0.0.1:3000/');
    expect(response.cookies.get('locale')).toBeUndefined();
  });
});
