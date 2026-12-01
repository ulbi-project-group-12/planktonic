import { describe, expect, it } from 'vitest';
import { letterLocale } from './mail-locale.js';

describe('letterLocale', () => {
  it('prefers the recipient’s saved language over the request’s', () => {
    expect(letterLocale('ru', 'en-US,en;q=0.9')).toBe('ru');
    expect(letterLocale('en', 'ru')).toBe('en');
  });

  it('falls back to the request’s language without a saved one', () => {
    expect(letterLocale(null, 'ru-RU,ru;q=0.9')).toBe('ru');
    expect(letterLocale(undefined, undefined)).toBe('en');
  });
});
