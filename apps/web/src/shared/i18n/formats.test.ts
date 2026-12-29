import { createFormatter } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { adminSizeParts, fileSizeParts, formats } from './formats';

const date = new Date('2026-11-30T14:05:00Z');

function formatterFor(locale: 'en' | 'ru') {
  return createFormatter({ locale, formats, timeZone: 'UTC', now: date });
}

describe('formats', () => {
  it('formats dates and times in English', () => {
    const format = formatterFor('en');
    expect(format.dateTime(date, 'date')).toBe('Nov 30, 2026');
    expect(format.dateTime(date, 'dateLong')).toBe('November 30, 2026');
    expect(format.dateTime(date, 'time')).toBe('2:05 PM');
  });

  it('formats dates and times in Russian', () => {
    const format = formatterFor('ru');
    expect(format.dateTime(date, 'dateLong')).toBe('30 ноября 2026 г.');
    expect(format.dateTime(date, 'time')).toBe('14:05');
  });

  it('formats numbers by locale', () => {
    expect(formatterFor('en').number(12345.6, 'integer')).toBe('12,346');
    expect(formatterFor('ru').number(12345.6, 'integer')).toBe('12 346');
    expect(formatterFor('en').number(1234, 'compact')).toBe('1.2K');
    expect(formatterFor('en').number(0.42, 'percent')).toBe('42%');
  });

  it('formats relative time by locale', () => {
    const anHourAgo = new Date(date.getTime() - 60 * 60 * 1000);
    expect(formatterFor('en').relativeTime(anHourAgo)).toBe('1 hour ago');
    expect(formatterFor('ru').relativeTime(anHourAgo)).toBe('1 час назад');
  });

  it('formats a file size in megabytes or kilobytes', () => {
    const en = formatterFor('en');
    expect(fileSizeParts(1.5 * 1024 * 1024)).toEqual([1.5, 'megabytes']);
    expect(en.number(...fileSizeParts(1.5 * 1024 * 1024))).toBe('1.5 MB');
    expect(en.number(...fileSizeParts(340 * 1024))).toMatch(/^340\s?kB$/i);
    expect(fileSizeParts(10)).toEqual([0.1, 'kilobytes']);
  });

  it('picks the unit of a platform-wide size from a digit string', () => {
    const GIB = 1024n ** 3n;
    expect(adminSizeParts('0')).toEqual([0, 'kilobytes']);
    expect(adminSizeParts('1')).toEqual([0.1, 'kilobytes']);
    expect(adminSizeParts('1536')).toEqual([1.5, 'kilobytes']);
    expect(adminSizeParts(String(GIB - 1024n * 1024n))).toEqual([1023, 'megabytes']);
    expect(adminSizeParts(String(GIB - 1n))).toEqual([1, 'gigabytes']);
    expect(adminSizeParts(String(GIB))).toEqual([1, 'gigabytes']);
    expect(adminSizeParts(String(1024n * GIB - 100n * GIB))).toEqual([924, 'gigabytes']);
    expect(adminSizeParts(String(1024n * GIB))).toEqual([1, 'terabytes']);
    // Above 2^53, where a number would already have lost the last digits.
    expect(adminSizeParts(String(2n ** 60n))).toEqual([1048576, 'terabytes']);
  });

  it('formats a platform-wide size by locale', () => {
    const size = String((5n * 1024n ** 3n) / 2n);
    expect(formatterFor('en').number(...adminSizeParts(size))).toBe('2.5 GB');
    expect(formatterFor('ru').number(...adminSizeParts(size))).toMatch(/^2,5\s?ГБ$/);
    expect(formatterFor('en').number(...adminSizeParts(String(1024n ** 4n)))).toBe('1 TB');
    expect(formatterFor('ru').number(...adminSizeParts(String(1024n ** 4n)))).toMatch(/^1\s?ТБ$/);
  });
});
