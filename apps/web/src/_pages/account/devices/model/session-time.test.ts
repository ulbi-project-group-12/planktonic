import { createFormatter } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { formats, type Locale } from '@/shared/i18n';
import { formatLastActiveAt, formatSignedInAt } from './session-time';

const now = new Date('2026-11-24T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const formatter = (locale: Locale) => createFormatter({ locale, formats, timeZone: 'UTC' });
const ru = formatter('ru');
const en = formatter('en');

describe('formatLastActiveAt', () => {
  it('leaves the first minute to the caller', () => {
    expect(formatLastActiveAt(ru, ago(30_000), now)).toBeUndefined();
    expect(formatLastActiveAt(en, now.toISOString(), now)).toBeUndefined();
  });

  it('pluralizes minutes the Russian way, rounding down', () => {
    expect(formatLastActiveAt(ru, ago(60_000), now)).toBe('1 минуту назад');
    expect(formatLastActiveAt(ru, ago(90_000), now)).toBe('1 минуту назад');
    expect(formatLastActiveAt(ru, ago(3 * 60_000), now)).toBe('3 минуты назад');
    expect(formatLastActiveAt(ru, ago(5 * 60_000), now)).toBe('5 минут назад');
    expect(formatLastActiveAt(ru, ago(21 * 60_000), now)).toBe('21 минуту назад');
  });

  it('pluralizes hours under a day', () => {
    expect(formatLastActiveAt(ru, ago(60 * 60_000), now)).toBe('1 час назад');
    expect(formatLastActiveAt(ru, ago(3 * 60 * 60_000), now)).toBe('3 часа назад');
    expect(formatLastActiveAt(ru, ago(12 * 60 * 60_000), now)).toBe('12 часов назад');
  });

  it('speaks English in English', () => {
    expect(formatLastActiveAt(en, ago(60_000), now)).toBe('1 minute ago');
    expect(formatLastActiveAt(en, ago(5 * 60_000), now)).toBe('5 minutes ago');
    expect(formatLastActiveAt(en, ago(3 * 60 * 60_000), now)).toBe('3 hours ago');
  });

  it('falls back to an absolute timestamp from a day up', () => {
    expect(formatLastActiveAt(ru, ago(25 * 60 * 60_000), now, 'UTC')).toBe('23 ноября в 11:00');
    expect(formatLastActiveAt(en, ago(25 * 60 * 60_000), now, 'UTC')).toBe(
      'November 23 at 11:00 AM',
    );
  });
});

describe('formatSignedInAt', () => {
  it('shows date and time without the year of the current year', () => {
    expect(formatSignedInAt(ru, '2026-11-10T09:30:00Z', now, 'UTC')).toBe('10 ноября в 09:30');
    expect(formatSignedInAt(en, '2026-11-10T09:30:00Z', now, 'UTC')).toBe(
      'November 10 at 09:30 AM',
    );
  });

  it('adds the year for a session from another year', () => {
    expect(formatSignedInAt(ru, '2025-05-01T09:30:00Z', now, 'UTC')).toBe('1 мая 2025 г. в 09:30');
    expect(formatSignedInAt(en, '2025-05-01T09:30:00Z', now, 'UTC')).toBe(
      'May 1, 2025 at 09:30 AM',
    );
  });

  it('reads the clock in the given zone', () => {
    expect(formatSignedInAt(ru, '2026-11-10T09:30:00Z', now, 'Europe/Moscow')).toBe(
      '10 ноября в 12:30',
    );
  });
});
