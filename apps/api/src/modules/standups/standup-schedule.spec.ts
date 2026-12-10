import { describe, expect, it } from 'vitest';
import {
  scheduledAt,
  standupLocalDate,
  standupLocalWeekday,
  standupRepeatOptions,
  standupSchedulerId,
} from './standup-schedule.js';
import { standupThreadBody } from './standup-run.repository.js';

describe('standup schedule (UL-371)', () => {
  it('dates a 09:00 Vladivostok run by Vladivostok, not by UTC', () => {
    // 09:00 on Thursday 10 December in Vladivostok (UTC+10) is 23:00 UTC on Wednesday the 9th.
    const at = new Date('2026-12-09T23:00:00.000Z');
    expect(standupLocalDate(at, 'Asia/Vladivostok')).toBe('2026-12-10');
    expect(standupLocalWeekday(at, 'Asia/Vladivostok')).toBe(4);
    expect(standupLocalDate(at, 'UTC')).toBe('2026-12-09');
    expect(standupLocalWeekday(at, 'UTC')).toBe(3);
  });

  it('dates a run west of UTC by its own evening', () => {
    // 20:00 on Sunday 13 December in New York is 01:00 UTC on Monday the 14th.
    const at = new Date('2026-12-14T01:00:00.000Z');
    expect(standupLocalDate(at, 'America/New_York')).toBe('2026-12-13');
    expect(standupLocalWeekday(at, 'America/New_York')).toBe(7);
  });

  it('takes the scheduled moment of a job, not the time it is processed', () => {
    expect(scheduledAt({ timestamp: 1_000, delay: 5_000 }).getTime()).toBe(6_000);
    expect(scheduledAt({ timestamp: 1_000 }).getTime()).toBe(1_000);
  });

  it('builds one scheduler id per configuration with the zone as tz', () => {
    expect(standupSchedulerId('cfg')).toBe('standup:cfg');
    expect(
      standupRepeatOptions({ localTime: '09:00', days: [1, 2, 3, 4, 5], tz: 'Asia/Vladivostok' }),
    ).toEqual({ pattern: '0 9 * * 1-5', tz: 'Asia/Vladivostok' });
  });

  it('writes the day and the questions into the thread root', () => {
    expect(standupThreadBody('2026-12-10', [{ text: 'Done?' }, { text: 'Blockers?' }])).toBe(
      '**Standup · 2026-12-10**\n\n1. Done?\n2. Blockers?',
    );
  });
});
