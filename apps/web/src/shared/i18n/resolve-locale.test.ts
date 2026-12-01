import { describe, expect, it } from 'vitest';
import { localeFromAcceptLanguage, parseLocale, resolveLocale } from './resolve-locale';

describe('localeFromAcceptLanguage', () => {
  it.each([
    ['en-US,en;q=0.9', 'en'],
    ['en-GB', 'en'],
    ['EN', 'en'],
    ['ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7', 'ru'],
    ['de-DE,de;q=0.9,en;q=0.8', 'en'],
    ['uk-UA,uk;q=0.9,ru;q=0.8', 'ru'],
    ['ru;q=0.5,en;q=0.8', 'en'],
    ['en;q=0,ru', 'ru'],
  ])('%s → %s', (header, expected) => {
    expect(localeFromAcceptLanguage(header)).toBe(expected);
  });

  it.each([[null], [undefined], [''], ['de-DE,fr;q=0.9'], ['*'], [';;,']])(
    'has no answer for %s',
    (header) => {
      expect(localeFromAcceptLanguage(header)).toBeUndefined();
    },
  );
});

describe('parseLocale', () => {
  it('accepts only known locales', () => {
    expect(parseLocale('en')).toBe('en');
    expect(parseLocale(' RU ')).toBe('ru');
    expect(parseLocale('de')).toBeUndefined();
    expect(parseLocale('')).toBeUndefined();
    expect(parseLocale(null)).toBeUndefined();
  });
});

describe('resolveLocale', () => {
  it('takes the explicit choice first', () => {
    expect(resolveLocale({ cookie: 'ru', acceptLanguage: 'en-US' })).toBe('ru');
    expect(resolveLocale({ cookie: 'en', acceptLanguage: 'ru-RU' })).toBe('en');
  });

  it('falls back to the browser language when the cookie is missing or unknown', () => {
    expect(resolveLocale({ acceptLanguage: 'en-US' })).toBe('en');
    expect(resolveLocale({ cookie: 'fr', acceptLanguage: 'en-US' })).toBe('en');
  });

  it('defaults to English', () => {
    expect(resolveLocale({})).toBe('en');
    expect(resolveLocale({ acceptLanguage: 'ja-JP' })).toBe('en');
  });

  it('puts the profile setting (UL-451) above everything else', () => {
    expect(resolveLocale({ profile: 'ru', cookie: 'en', acceptLanguage: 'en-US' })).toBe('ru');
    expect(resolveLocale({ profile: null, cookie: 'ru', acceptLanguage: 'en-US' })).toBe('ru');
    expect(resolveLocale({ profile: 'xx', acceptLanguage: 'ru-RU' })).toBe('ru');
  });
});
