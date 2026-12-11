import type { WorkHours } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { nextAllowedAt, planDelivery } from './quiet-time.js';

const weekdays: WorkHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

function user(tz: string, workHours: WorkHours | null = weekdays, dndUntil: Date | null = null) {
  return { tz, workHours, dndUntil };
}

const at = (iso: string) => new Date(iso);

describe('nextAllowedAt: 9–18 on weekdays in Asia/Vladivostok (UTC+10, no daylight saving)', () => {
  const vladivostok = user('Asia/Vladivostok');

  it('08:59 local waits until 09:00 local', () => {
    // Thursday 10 Dec 2026, 08:59 in Vladivostok = 22:59Z on the 9th.
    expect(nextAllowedAt(vladivostok, at('2026-12-09T22:59:00.000Z'))).toEqual(
      at('2026-12-09T23:00:00.000Z'),
    );
  });

  it('09:00 local is inside: now', () => {
    const now = at('2026-12-09T23:00:00.000Z');
    expect(nextAllowedAt(vladivostok, now)).toEqual(now);
  });

  it('17:59 local is inside and 18:00 local is outside', () => {
    const lastMinute = at('2026-12-10T07:59:00.000Z');
    expect(nextAllowedAt(vladivostok, lastMinute)).toEqual(lastMinute);
    // 18:00 Thursday -> Friday 09:00 local = 23:00Z Thursday.
    expect(nextAllowedAt(vladivostok, at('2026-12-10T08:00:00.000Z'))).toEqual(
      at('2026-12-10T23:00:00.000Z'),
    );
  });

  it('Friday evening waits until Monday 09:00', () => {
    // Friday 11 Dec, 19:00 local -> Monday 14 Dec, 09:00 local = 23:00Z on Sunday the 13th.
    expect(nextAllowedAt(vladivostok, at('2026-12-11T09:00:00.000Z'))).toEqual(
      at('2026-12-13T23:00:00.000Z'),
    );
  });

  it('a weekend morning waits until Monday', () => {
    // Saturday 12 Dec, 10:00 local.
    expect(nextAllowedAt(vladivostok, at('2026-12-12T00:00:00.000Z'))).toEqual(
      at('2026-12-13T23:00:00.000Z'),
    );
  });
});

describe('nextAllowedAt across a daylight-saving change', () => {
  it('Europe/Berlin: Friday before summer time -> Monday 09:00 CEST', () => {
    // Friday 27 Mar 2026, 19:00 CET (18:00Z). Summer time starts on Sunday the 29th, so Monday
    // 09:00 is UTC+2: 07:00Z, not 08:00Z.
    expect(nextAllowedAt(user('Europe/Berlin'), at('2026-03-27T18:00:00.000Z'))).toEqual(
      at('2026-03-30T07:00:00.000Z'),
    );
  });

  it('America/New_York: Friday before winter time -> Monday 09:00 EST', () => {
    // Friday 30 Oct 2026, 19:00 EDT (23:00Z). Winter time starts on Sunday 1 Nov, so Monday
    // 09:00 is UTC-5: 14:00Z.
    expect(nextAllowedAt(user('America/New_York'), at('2026-10-30T23:00:00.000Z'))).toEqual(
      at('2026-11-02T14:00:00.000Z'),
    );
  });
});

describe('nextAllowedAt without working hours', () => {
  it('is always allowed', () => {
    const now = at('2026-12-12T03:00:00.000Z');
    expect(nextAllowedAt(user('Europe/Moscow', null), now)).toEqual(now);
  });

  it('still honours "do not disturb"', () => {
    const dndUntil = at('2026-12-12T05:00:00.000Z');
    expect(
      nextAllowedAt(user('Europe/Moscow', null, dndUntil), at('2026-12-12T03:00:00.000Z')),
    ).toEqual(dndUntil);
  });
});

describe('nextAllowedAt with "do not disturb"', () => {
  it('an end inside working hours is the moment', () => {
    // Moscow (UTC+3), Thursday 10 Dec: "do not disturb" until 12:00 local = 09:00Z.
    const dndUntil = at('2026-12-10T09:00:00.000Z');
    expect(
      nextAllowedAt(user('Europe/Moscow', weekdays, dndUntil), at('2026-12-10T07:00:00.000Z')),
    ).toEqual(dndUntil);
  });

  it('an end after working hours moves to the next working morning', () => {
    // Until 20:00 local Thursday -> Friday 09:00 local = 06:00Z.
    const dndUntil = at('2026-12-10T17:00:00.000Z');
    expect(
      nextAllowedAt(user('Europe/Moscow', weekdays, dndUntil), at('2026-12-10T10:00:00.000Z')),
    ).toEqual(at('2026-12-11T06:00:00.000Z'));
  });

  it('an end that has passed is ignored', () => {
    const now = at('2026-12-10T10:00:00.000Z');
    expect(
      nextAllowedAt(user('Europe/Moscow', weekdays, at('2026-12-10T09:00:00.000Z')), now),
    ).toEqual(now);
  });
});

describe('planDelivery with working hours', () => {
  it('outside working hours: in-app now, external deferred to the next interval', () => {
    expect(planDelivery(user('Asia/Vladivostok'), at('2026-12-11T09:00:00.000Z'))).toEqual({
      inApp: true,
      external: 'deferred',
      sendAt: at('2026-12-13T23:00:00.000Z'),
    });
  });

  it('inside working hours: everything now', () => {
    const now = at('2026-12-10T00:00:00.000Z');
    expect(planDelivery(user('Asia/Vladivostok'), now)).toEqual({
      inApp: true,
      external: 'now',
      sendAt: now,
    });
  });
});
