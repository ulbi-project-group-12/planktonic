import type { StandupAnswer } from '@app/contracts';
import { expect, it } from 'vitest';
import { laterAnswer } from './later-answer';

const answer = (messageId: string, version: number, hour = 1): StandupAnswer => ({
  runId: 'run',
  messageId,
  version,
  editedInThread: false,
  answers: [],
  createdAt: `2026-12-10T0${String(hour)}:00:00.000Z`,
  updatedAt: `2026-12-10T0${String(hour)}:00:00.000Z`,
});

const stored = answer('a', 2, 2);
const base = { messageId: 'a', version: 1 };

it.each<[string, StandupAnswer | null, typeof base | null, 'read' | 'stored']>([
  ['an older version', answer('a', 1, 2), base, 'stored'],
  ['a newer version', answer('a', 3, 2), base, 'read'],
  ['a message posted earlier, at a higher version', answer('b', 5, 1), base, 'stored'],
  ['a message posted later, at a lower version', answer('b', 1, 3), base, 'read'],
  ['no answer, after a rewrite of the same message', null, base, 'read'],
  ['no answer, after a first answer', null, null, 'stored'],
  ['no answer, after another message', null, { messageId: 'b', version: 1 }, 'stored'],
])('compares with %s', (_name, read, sentBase, later) => {
  expect(laterAnswer(read, stored, sentBase)).toBe(later === 'read' ? read : stored);
});
