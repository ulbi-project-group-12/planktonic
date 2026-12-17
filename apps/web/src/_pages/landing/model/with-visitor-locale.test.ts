import { afterEach, describe, expect, it } from 'vitest';
import { withVisitorLocale } from './with-visitor-locale';

function setLocaleCookie(value: string | undefined) {
  document.cookie = value === undefined ? 'locale=; Max-Age=0; Path=/' : `locale=${value}; Path=/`;
}

describe('withVisitorLocale', () => {
  afterEach(() => {
    setLocaleCookie(undefined);
  });

  it('leaves the link alone without a choice', () => {
    expect(withVisitorLocale('https://app.example.com/register')).toBe(
      'https://app.example.com/register',
    );
  });

  it('passes the chosen language through the app host', () => {
    setLocaleCookie('ru');

    expect(withVisitorLocale('https://app.example.com/workspaces')).toBe(
      'https://app.example.com/set-locale?locale=ru&returnTo=%2Fworkspaces',
    );
  });

  it('ignores an unknown language', () => {
    setLocaleCookie('de');

    expect(withVisitorLocale('https://app.example.com/register')).toBe(
      'https://app.example.com/register',
    );
  });
});
