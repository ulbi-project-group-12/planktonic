import { createFormatter } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { formats, type Locale } from '@/shared/i18n';
import { formatInviteExpiresAt } from './invite-time';

const now = new Date('2026-11-26T12:00:00Z');
const formatter = (locale: Locale) => createFormatter({ locale, formats, timeZone: 'UTC' });

describe('formatInviteExpiresAt', () => {
  it('says day, month and time in Russian, without the current year', () => {
    expect(formatInviteExpiresAt(formatter('ru'), '2026-11-27T14:32:00Z', now, 'UTC')).toBe(
      '27 ноября в 14:32',
    );
  });

  it('speaks English in English', () => {
    expect(formatInviteExpiresAt(formatter('en'), '2026-11-27T14:32:00Z', now, 'UTC')).toBe(
      'November 27 at 02:32 PM',
    );
  });

  it('adds the year when it differs from now', () => {
    expect(formatInviteExpiresAt(formatter('ru'), '2027-01-02T09:05:00Z', now, 'UTC')).toBe(
      '2 января 2027 г. в 09:05',
    );
  });

  it('takes the year in the given time zone', () => {
    // 1 January 01:00 UTC is still 31 December in New York.
    const newYear = new Date('2026-12-31T12:00:00Z');
    expect(
      formatInviteExpiresAt(formatter('ru'), '2027-01-01T01:00:00Z', newYear, 'America/New_York'),
    ).toBe('31 декабря в 20:00');
  });
});
