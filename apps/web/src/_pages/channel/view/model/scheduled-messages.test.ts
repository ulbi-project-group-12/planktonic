import { describe, expect, it } from 'vitest';
import {
  fromLocalInputValue,
  isValidSendAt,
  schedulePresetTime,
  toLocalInputValue,
} from './scheduled-messages';

// Local times throughout: the presets are the author's own clock (the browser's time zone).
const wednesdayEvening = new Date(2026, 11, 9, 21, 30);

describe('schedulePresetTime', () => {
  it('puts "in 1 hour" an hour from now', () => {
    expect(schedulePresetTime('in1Hour', wednesdayEvening)).toEqual(new Date(2026, 11, 9, 22, 30));
  });

  it('puts "tomorrow" at 9:00 local time', () => {
    expect(schedulePresetTime('tomorrowMorning', wednesdayEvening)).toEqual(
      new Date(2026, 11, 10, 9, 0),
    );
  });

  it('puts "Monday" at 9:00 on the next Monday, a week ahead on a Monday', () => {
    expect(schedulePresetTime('mondayMorning', wednesdayEvening)).toEqual(
      new Date(2026, 11, 14, 9, 0),
    );
    expect(schedulePresetTime('mondayMorning', new Date(2026, 11, 14, 8, 0))).toEqual(
      new Date(2026, 11, 21, 9, 0),
    );
    expect(schedulePresetTime('mondayMorning', new Date(2026, 11, 13, 23, 0))).toEqual(
      new Date(2026, 11, 14, 9, 0),
    );
  });
});

describe('datetime-local values', () => {
  it('round-trips a local time', () => {
    const value = toLocalInputValue(new Date(2026, 0, 5, 7, 4));
    expect(value).toBe('2026-01-05T07:04');
    expect(fromLocalInputValue(value)).toEqual(new Date(2026, 0, 5, 7, 4));
  });

  it.each(['', '2026-01-05', 'tomorrow'])('reads %j as no time', (value) => {
    expect(fromLocalInputValue(value)).toBeNull();
  });
});

describe('isValidSendAt', () => {
  it('accepts the future up to a year ahead, and nothing else', () => {
    expect(isValidSendAt(new Date(2026, 11, 9, 21, 31), wednesdayEvening)).toBe(true);
    expect(isValidSendAt(wednesdayEvening, wednesdayEvening)).toBe(false);
    expect(isValidSendAt(new Date(2026, 11, 9, 21, 0), wednesdayEvening)).toBe(false);
    expect(isValidSendAt(new Date(2027, 11, 10, 21, 30), wednesdayEvening)).toBe(false);
  });
});
