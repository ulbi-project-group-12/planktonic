import { describe, expect, it } from 'vitest';
import { requestLocale } from './request-locale.js';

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
