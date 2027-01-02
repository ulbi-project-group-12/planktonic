import { type UpdateStandupConfigRequest, UpdateStandupConfigRequestSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { standupConfigChanges } from './standup-config-changes.js';

const daily = '019a8f00-0000-7000-8000-000000000101';
const random = '019a8f00-0000-7000-8000-000000000102';
const other = '019a8f00-0000-7000-8000-000000000103';
const q1 = '019a8f00-0000-7000-8000-000000000201';

const stored = {
  channelId: daily,
  questions: [
    { id: q1, text: 'Done?' },
    { id: '019a8f00-0000-7000-8000-000000000202', text: 'Next?' },
  ],
  localTime: '10:00',
  days: [1, 2, 3],
  tz: 'Europe/Berlin',
  enabled: true,
};
const seen = { localTime: '10:00', days: [1, 2, 3], tz: 'Europe/Berlin' };
const nine = { localTime: '09:00', days: [3, 1], tz: 'Europe/Berlin' };

const changes = (input: unknown, replaceableChannel = false) =>
  standupConfigChanges(
    stored,
    UpdateStandupConfigRequestSchema.parse(input) satisfies UpdateStandupConfigRequest,
    { replaceableChannel },
  );

describe('what a save of the standup settings changes (UL-1042)', () => {
  it.each([
    ['nothing sent', {}, {}],
    [
      'the switch, as the person has seen it',
      { enabled: false, expected: { enabled: [true] } },
      { enabled: false },
    ],
    ['the switch, for an older client', { enabled: false }, { enabled: false }],
    [
      'the channel',
      { channelId: random, expected: { channelId: [other, daily] } },
      { channelId: random },
    ],
    [
      'the channel, seen in upper case',
      { channelId: random.toUpperCase(), expected: { channelId: [daily.toUpperCase()] } },
      { channelId: random },
    ],
    [
      'the stored channel in upper case, seen as none',
      { channelId: daily.toUpperCase(), expected: { channelId: [] } },
      {},
    ],
    [
      'the schedule, its days in any order',
      { ...nine, expected: { schedule: [{ ...seen, days: [3, 2, 1] }] } },
      { ...nine, days: [1, 3] },
    ],
    [
      'the questions',
      { questions: [{ text: 'New?' }], expected: { questions: [['Old?'], ['Done?', 'Next?']] } },
      { questions: [{ text: 'New?' }] },
    ],
    [
      'what is stored already, whatever was expected: a save sent again',
      {
        enabled: true,
        channelId: daily,
        ...seen,
        days: [2, 1, 3],
        questions: [{ text: 'Done?' }, { text: 'Next?' }],
        expected: {
          enabled: [false],
          channelId: [random],
          schedule: [nine],
          questions: [['Older?']],
        },
      },
      {},
    ],
  ])('%s', (_name, input, expected) => {
    expect(changes(input)).toEqual(expected);
  });

  it.each([
    ['the switch', { enabled: false, expected: { enabled: [false] } }],
    ['the channel', { channelId: random, expected: { channelId: [other] } }],
    [
      'the channel, whatever the case',
      { channelId: random, expected: { channelId: [other.toUpperCase()] } },
    ],
    ['the time', { ...nine, expected: { schedule: [{ ...seen, localTime: '11:00' }] } }],
    ['the days', { ...nine, expected: { schedule: [{ ...seen, days: [1, 2] }] } }],
    ['the zone alone', { ...nine, expected: { schedule: [{ ...seen, tz: 'UTC' }] } }],
    ['a question', { questions: [{ text: 'A?' }], expected: { questions: [['Done?']] } }],
    [
      'the order of the questions',
      { questions: [{ text: 'A?' }], expected: { questions: [['Next?', 'Done?']] } },
    ],
    ['anything, seen as not set up yet', { enabled: false, expected: { enabled: [] } }],
    [
      'one part of two',
      {
        enabled: false,
        questions: [{ text: 'A?' }],
        expected: { enabled: [true], questions: [['B?']] },
      },
    ],
  ])('is a conflict: somebody else has changed %s', (_name, input) => {
    expect(changes(input)).toBe('conflict');
  });

  it('asks about no channel that has to be replaced anyway', () => {
    const input = { channelId: random, expected: { channelId: [other] } };
    expect(changes(input, true)).toEqual({ channelId: random });
    // Of the other parts it says nothing.
    expect(changes({ ...input, enabled: false, expected: { enabled: [false] } }, true)).toBe(
      'conflict',
    );
  });
});
