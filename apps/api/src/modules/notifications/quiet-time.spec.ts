import { describe, expect, it } from 'vitest';
import { activeDndUntil, isQuiet, planDelivery, presetEndsAt } from './quiet-time.js';

const until = new Date('2026-12-10T15:00:00.000Z');
const before = new Date('2026-12-10T14:59:59.999Z');

describe('isQuiet', () => {
  it('is true until the end and false from the end on', () => {
    expect(isQuiet({ dndUntil: until }, before)).toBe(true);
    expect(isQuiet({ dndUntil: until }, until)).toBe(false);
    expect(isQuiet({ dndUntil: until }, new Date('2026-12-10T16:00:00.000Z'))).toBe(false);
  });

  it('is false when "do not disturb" is off', () => {
    expect(isQuiet({ dndUntil: null }, before)).toBe(false);
  });

  it('reads an expired end as off', () => {
    expect(activeDndUntil({ dndUntil: until }, before)).toBe(until);
    expect(activeDndUntil({ dndUntil: until }, until)).toBeNull();
    expect(activeDndUntil({ dndUntil: null }, before)).toBeNull();
  });
});

describe('planDelivery', () => {
  it('creates the in-app notification during "do not disturb" and defers only external channels', () => {
    expect(planDelivery({ dndUntil: until }, before)).toEqual({
      inApp: true,
      external: 'deferred',
      sendAt: until,
    });
  });

  it('sends everything at once outside "do not disturb"', () => {
    expect(planDelivery({ dndUntil: until }, until)).toEqual({
      inApp: true,
      external: 'now',
      sendAt: until,
    });
    expect(planDelivery({ dndUntil: null }, before)).toEqual({
      inApp: true,
      external: 'now',
      sendAt: before,
    });
  });
});

describe('presetEndsAt', () => {
  it('"hour" ends one hour later', () => {
    expect(presetEndsAt('hour', 'Asia/Vladivostok', new Date('2026-12-10T12:34:56.789Z'))).toEqual(
      new Date('2026-12-10T13:34:56.789Z'),
    );
  });

  it('"morning" in the evening ends at 09:00 tomorrow in the user zone', () => {
    // 22:00 in Vladivostok (UTC+10) on 10 Dec -> 09:00 on 11 Dec there = 23:00Z on 10 Dec.
    expect(
      presetEndsAt('morning', 'Asia/Vladivostok', new Date('2026-12-10T12:00:00.000Z')),
    ).toEqual(new Date('2026-12-10T23:00:00.000Z'));
  });

  it('"morning" after midnight ends at 09:00 the same day', () => {
    // 02:00 in Moscow (UTC+3) on 11 Dec -> 09:00 on 11 Dec = 06:00Z.
    expect(presetEndsAt('morning', 'Europe/Moscow', new Date('2026-12-10T23:00:00.000Z'))).toEqual(
      new Date('2026-12-11T06:00:00.000Z'),
    );
  });

  it('"morning" at 08:59 is one minute away and at 09:00 sharp is the next day', () => {
    expect(presetEndsAt('morning', 'Europe/Moscow', new Date('2026-12-11T05:59:00.000Z'))).toEqual(
      new Date('2026-12-11T06:00:00.000Z'),
    );
    expect(presetEndsAt('morning', 'Europe/Moscow', new Date('2026-12-11T06:00:00.000Z'))).toEqual(
      new Date('2026-12-12T06:00:00.000Z'),
    );
  });

  it('"morning" across a daylight-saving change keeps 09:00 local', () => {
    // Berlin moves to summer time on 29 Mar 2026: 21:00 CET on the 28th -> 09:00 CEST = 07:00Z.
    expect(presetEndsAt('morning', 'Europe/Berlin', new Date('2026-03-28T20:00:00.000Z'))).toEqual(
      new Date('2026-03-29T07:00:00.000Z'),
    );
    // And back on 25 Oct 2026: 21:00 CEST on the 24th -> 09:00 CET = 08:00Z.
    expect(presetEndsAt('morning', 'Europe/Berlin', new Date('2026-10-24T19:00:00.000Z'))).toEqual(
      new Date('2026-10-25T08:00:00.000Z'),
    );
  });

  it('"morning" east of the date line uses the local calendar day', () => {
    // 10:00Z on 10 Dec is 23:00 on 10 Dec in Auckland (UTC+13) -> 09:00 on 11 Dec = 20:00Z.
    expect(
      presetEndsAt('morning', 'Pacific/Auckland', new Date('2026-12-10T10:00:00.000Z')),
    ).toEqual(new Date('2026-12-10T20:00:00.000Z'));
  });
});
