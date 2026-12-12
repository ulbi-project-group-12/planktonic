import { describe, expect, it } from 'vitest';
import { formatStandupDate } from './format-standup-date';

describe('formatStandupDate', () => {
  it('keeps the calendar day whatever the reader’s zone', () => {
    expect(formatStandupDate('2026-12-10', 'en')).toBe('Thu, December 10, 2026');
  });

  it('formats in the reader’s language', () => {
    expect(formatStandupDate('2026-12-10', 'ru')).toContain('10 декабря 2026');
  });
});
