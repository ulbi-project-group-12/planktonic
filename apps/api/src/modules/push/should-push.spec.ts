import { describe, expect, it } from 'vitest';
import { type PushFacts, type PushSkipReason, shouldPush } from './should-push.js';

/** A Wednesday, 12:00 UTC. */
const NOW = new Date('2026-07-15T12:00:00Z');
const at = (iso: string) => new Date(iso);
const OFFICE = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

const facts = (patch: Partial<PushFacts> = {}): PushFacts => ({
  isAuthor: false,
  archived: false,
  level: 'ALL',
  mentioned: false,
  read: false,
  dndUntil: null,
  tz: 'UTC',
  workHours: null,
  ...patch,
});

const skip = (reason: PushSkipReason) => ({ send: false, reason });

describe('shouldPush', () => {
  it('sends an unread message to a person with no settings', () => {
    expect(shouldPush(facts(), NOW)).toEqual({ send: true });
  });

  it.each<[string, PushFacts | null, PushSkipReason]>([
    ['somebody who cannot read the channel', null, 'no_access'],
    ['the author', facts({ isAuthor: true }), 'author'],
    ['a reader of an archived channel', facts({ archived: true }), 'archived'],
    ['level NONE', facts({ level: 'NONE' }), 'level'],
    ['level NONE, mention or not', facts({ level: 'NONE', mentioned: true }), 'level'],
    ['level MENTIONS without a mention', facts({ level: 'MENTIONS' }), 'level'],
    ['somebody who has read it', facts({ read: true }), 'read'],
  ])('sends nothing to %s', (_name, input, reason) => {
    expect(shouldPush(input, NOW)).toEqual(skip(reason));
  });

  it('sends a mention at level MENTIONS', () => {
    expect(shouldPush(facts({ level: 'MENTIONS', mentioned: true }), NOW)).toEqual({ send: true });
  });

  it('sends nothing during "do not disturb", and again from its end on', () => {
    const dndUntil = at('2026-07-15T12:00:01Z');
    expect(shouldPush(facts({ dndUntil }), NOW)).toEqual(skip('quiet'));
    expect(shouldPush(facts({ dndUntil }), dndUntil)).toEqual({ send: true });
    expect(shouldPush(facts({ dndUntil }), at('2026-07-15T12:00:02Z'))).toEqual({ send: true });
  });

  it('counts working hours in the zone of the person', () => {
    // 12:00 UTC is 21:00 in Tokyo and 08:00 in New York; 14:00 UTC is 10:00 in New York.
    expect(shouldPush(facts({ workHours: OFFICE, tz: 'Asia/Tokyo' }), NOW)).toEqual(skip('quiet'));
    const newYork = facts({ workHours: OFFICE, tz: 'America/New_York' });
    expect(shouldPush(newYork, NOW)).toEqual(skip('quiet'));
    expect(shouldPush(newYork, at('2026-07-15T14:00:00Z'))).toEqual({ send: true });
    expect(shouldPush(newYork, at('2026-07-18T14:00:00Z'))).toEqual(skip('quiet'));
  });

  it('follows a change of the clocks', () => {
    // Berlin moves from UTC+1 to UTC+2 on Sunday 2026-03-29, so 09:00 there is 07:00 UTC that day.
    const sunday = facts({ workHours: { ...OFFICE, days: [7] }, tz: 'Europe/Berlin' });
    expect(shouldPush(sunday, at('2026-03-29T06:59:00Z'))).toEqual(skip('quiet'));
    expect(shouldPush(sunday, at('2026-03-29T07:00:00Z'))).toEqual({ send: true });
    expect(shouldPush(sunday, at('2026-03-22T07:30:00Z'))).toEqual(skip('quiet'));
  });

  it('names the first reason in the order of the rules', () => {
    const everything = facts({
      isAuthor: true,
      archived: true,
      level: 'NONE',
      dndUntil: at('2026-07-15T13:00:00Z'),
      read: true,
    });
    const order: [Partial<PushFacts>, PushSkipReason][] = [
      [{}, 'author'],
      [{ isAuthor: false }, 'archived'],
      [{ archived: false }, 'level'],
      [{ level: 'ALL' }, 'quiet'],
      [{ dndUntil: null }, 'read'],
    ];
    let current = everything;
    for (const [patch, reason] of order) {
      current = { ...current, ...patch };
      expect(shouldPush(current, NOW)).toEqual(skip(reason));
    }
  });
});
