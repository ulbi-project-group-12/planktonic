import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { setLocaleRoute } from './set-locale-route';

function request(query: string, headers: Record<string, string> = {}) {
  // A real request always carries Host; the redirect is built from it.
  return new NextRequest(new URL(`/set-locale${query}`, 'http://127.0.0.1:3000'), {
    headers: { host: '127.0.0.1:3000', ...headers },
  });
}

describe('setLocaleRoute', () => {
  it('remembers the choice for a year and goes back to the page', () => {
    const response = setLocaleRoute(request('?locale=ru&returnTo=%2Fworkspaces'));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://127.0.0.1:3000/workspaces');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = response.cookies.get('locale');
    expect(cookie).toMatchObject({ value: 'ru', path: '/', sameSite: 'lax', secure: false });
    expect(cookie?.maxAge).toBe(60 * 60 * 24 * 365);
  });

  it('redirects on the public origin and marks the cookie Secure behind https', () => {
    const response = setLocaleRoute(
      request('?locale=en&returnTo=%2F%3Futm%3Dx', {
        host: 'app.example.com',
        'x-forwarded-proto': 'https',
      }),
    );

    expect(response.headers.get('location')).toBe('https://app.example.com/?utm=x');
    expect(response.cookies.get('locale')).toMatchObject({ value: 'en', secure: true });
  });

  it.each([
    'https://evil.test',
    '//evil.test',
    '/\t/evil.test',
    '/\n/evil.test',
    '/\r\\evil.test',
    'evil',
  ])('never leaves the site for returnTo=%s', (returnTo) => {
    const response = setLocaleRoute(request(`?locale=en&returnTo=${encodeURIComponent(returnTo)}`));
    expect(response.headers.get('location')).toBe('http://127.0.0.1:3000/');
  });

  it('drops the mirrored profile language, which would outrank the choice (UL-451)', () => {
    const response = setLocaleRoute(
      request('?locale=en&returnTo=%2F', { cookie: 'profile_locale=ru; locale=ru' }),
    );

    expect(response.cookies.get('locale')).toMatchObject({ value: 'en' });
    expect(response.cookies.get('profile_locale')).toMatchObject({ value: '', maxAge: 0 });
  });

  it('leaves a missing profile cookie alone', () => {
    const response = setLocaleRoute(request('?locale=en&returnTo=%2F'));
    expect(response.cookies.get('profile_locale')).toBeUndefined();
  });

  it('ignores an unknown language', () => {
    const response = setLocaleRoute(request('?locale=de'));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://127.0.0.1:3000/');
    expect(response.cookies.get('locale')).toBeUndefined();
  });
});
