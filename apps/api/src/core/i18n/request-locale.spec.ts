import { describe, expect, it } from 'vitest';
import { navigationLocale, requestLocale } from './request-locale.js';

describe('requestLocale', () => {
  it.each([
    [undefined, 'en'],
    ['', 'en'],
    ['ru', 'ru'],
    ['ru-RU,ru;q=0.9,en;q=0.8', 'ru'],
    ['de, en;q=0.8, ru;q=0.5', 'en'],
    ['de, ru;q=0.8, en;q=0.5', 'ru'],
    ['en;q=0.2, ru;q=0.9', 'ru'],
    ['ru;q=0, en', 'en'],
    ['fr, de', 'en'],
    ['*', 'en'],
  ])('%j → %s', (header, locale) => {
    expect(requestLocale(header)).toBe(locale);
  });
});

describe('navigationLocale', () => {
  it('prefers the web app switcher cookie over the browser language', () => {
    expect(navigationLocale('theme=dark; locale=ru; other=1', 'en-US,en;q=0.9')).toBe('ru');
    expect(navigationLocale('locale=en', 'ru')).toBe('en');
  });

  it('falls back to Accept-Language without a usable cookie', () => {
    expect(navigationLocale(undefined, 'ru')).toBe('ru');
    expect(navigationLocale('locale=de', 'ru')).toBe('ru');
    expect(navigationLocale('profile_locale=en', 'ru')).toBe('ru');
  });
});
