import { describe, expect, it } from 'vitest';
import { keyify } from './keyify';

describe('keyify', () => {
  it('takes the initials of a multiword name', () => {
    expect(keyify('Веб приложение')).toBe('VP');
    expect(keyify('Mobile App 2026')).toBe('MA');
  });

  it('takes the first letters of a single word, capped at 10', () => {
    expect(keyify('Монолит')).toBe('MONOLIT');
    expect(keyify('Backend')).toBe('BACKEND');
    expect(keyify('Суперпроектмегаплатформа')).toBe('SUPERPROEK');
  });

  it('suggests nothing when the key would be shorter than two characters', () => {
    expect(keyify('А')).toBe('');
    expect(keyify('x')).toBe('');
    expect(keyify('1С Б')).toBe('');
    // Two characters is the shortest key the contract accepts.
    expect(keyify('Аб')).toBe('AB');
    expect(keyify('А Б')).toBe('AB');
  });

  it('transliterates cyrillic before splitting', () => {
    expect(keyify('Ёлка проект')).toBe('YP');
    expect(keyify('Журнал')).toBe('ZHURNAL');
  });

  it('skips words that do not start with a letter', () => {
    // The single remaining letter-word follows the one-word rule.
    expect(keyify('1С Бухгалтерия')).toBe('BUKHGALTER');
    expect(keyify('42 ответов')).toBe('OTVETOV');
    expect(keyify('Веб 2.0 Приложение')).toBe('VP');
  });

  it('returns an empty string when nothing key-able remains', () => {
    expect(keyify('')).toBe('');
    expect(keyify('!!!')).toBe('');
    expect(keyify('123')).toBe('');
    expect(keyify('— —')).toBe('');
  });

  it('ignores punctuation and case', () => {
    expect(keyify('  веб-приложение!  ')).toBe('VP');
    expect(keyify('ios app')).toBe('IA');
  });
});
