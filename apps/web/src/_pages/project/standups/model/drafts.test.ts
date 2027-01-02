import { expect, it } from 'vitest';
import type { StandupConfig } from '@/shared/api';
import { changePart, conflictsOf, toStored } from './drafts';

const daily = '019a8f00-0000-7000-8000-000000000101';
const random = '019a8f00-0000-7000-8000-000000000102';
const third = '019a8f00-0000-7000-8000-000000000103';
const config: StandupConfig = {
  channelId: daily,
  questions: [{ id: '019a8f00-0000-7000-8000-000000000201', text: 'Done?' }],
  localTime: '10:00',
  days: [1],
  tz: 'UTC',
  enabled: true,
  updatedAt: '2026-12-10T00:00:00.000Z',
};

it.each([
  ['asks', null, ['channelId']],
  ['does not ask', '2026-12-10T00:00:00.000Z', []],
] as const)(
  '%s about the channel a colleague has chosen when it is archived at %s',
  (_, archivedAt, asked) => {
    const stored = toStored(config);
    const drafts = changePart({}, 'channelId', random, stored);
    const now = { ...config, channelId: third };
    expect(conflictsOf(drafts, { config: now, channels: [{ id: third, archivedAt }] })).toEqual(
      asked,
    );
  },
);
