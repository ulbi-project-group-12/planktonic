import { describe, expect, it } from 'vitest';
import { activeUntil, isoToWallTime, isSameDayIn, wallTimeToIso } from './dnd-time';

describe('wallTimeToIso', () => {
  it('reads the field in the profile zone, not the browser zone', () => {
    expect(wallTimeToIso('2026-12-11T09:00', 'Asia/Vladivostok')).toBe('2026-12-10T23:00:00.000Z');
    expect(wallTimeToIso('2026-12-11T09:00', 'Europe/Moscow')).toBe('2026-12-11T06:00:00.000Z');
  });

  it('follows daylight saving of the zone', () => {
    expect(wallTimeToIso('2026-07-01T09:00', 'Europe/Berlin')).toBe('2026-07-01T07:00:00.000Z');
    expect(wallTimeToIso('2026-01-01T09:00', 'Europe/Berlin')).toBe('2026-01-01T08:00:00.000Z');
  });

  it('refuses an incomplete value', () => {
    expect(wallTimeToIso('', 'UTC')).toBeNull();
    expect(wallTimeToIso('2026-12-11', 'UTC')).toBeNull();
  });
});

describe('isoToWallTime', () => {
  it('is the inverse of wallTimeToIso', () => {
    expect(isoToWallTime(new Date('2026-12-10T23:00:00.000Z'), 'Asia/Vladivostok')).toBe(
      '2026-12-11T09:00',
    );
  });
});

describe('isSameDayIn', () => {
  it('compares calendar days of the zone', () => {
    const evening = new Date('2026-12-10T12:00:00.000Z'); // 22:00 in Vladivostok
    const morning = new Date('2026-12-10T23:00:00.000Z'); // 09:00 next day there
    expect(isSameDayIn(evening, morning, 'Asia/Vladivostok')).toBe(false);
    expect(isSameDayIn(evening, morning, 'UTC')).toBe(true);
  });
});

describe('activeUntil', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');

  it('is the end while it lasts and null after it or when off', () => {
    expect(activeUntil('2026-12-10T13:00:00.000Z', now)).toEqual(
      new Date('2026-12-10T13:00:00.000Z'),
    );
    expect(activeUntil('2026-12-10T12:00:00.000Z', now)).toBeNull();
    expect(activeUntil(null, now)).toBeNull();
    expect(activeUntil(undefined, now)).toBeNull();
  });
});
