// UL-325: which links are written, changed and removed. On real rows:
// test/integration/github-pr-links.int-spec.ts.
import { describe, expect, it } from 'vitest';
import { parsePullRequestTaskLinks } from '../../tasks/pr-task-links.js';
import {
  limitTaskLinks,
  MAX_TASK_LINKS,
  planTaskLinks,
  type StoredTaskLink,
} from './pull-request-links.js';

const stored = (change: Partial<StoredTaskLink> = {}): StoredTaskLink => ({
  taskId: 'task',
  source: 'TITLE',
  drives: true,
  manual: false,
  ...change,
});
const title = { taskId: 'task', source: 'TITLE', drives: true } as const;
const mention = { taskId: 'task', source: 'BODY', drives: false } as const;
const byHand = { taskId: 'task', source: 'MANUAL', drives: false } as const;
const nothing = { create: [], update: [], remove: [], newlyDriving: [] };

describe('planTaskLinks', () => {
  it.each([
    ['adds a link that drives', [], [title], { create: [title], newlyDriving: ['task'] }],
    ['adds a mention', [], [mention], { create: [mention] }],
    ['writes nothing when nothing changed', [stored()], [title], {}],
    ['removes a link the text no longer has', [stored()], [], { remove: ['task'] }],
    [
      'lets a mention drive once the title has the key',
      [stored({ source: 'BODY', drives: false })],
      [title],
      { update: [title], newlyDriving: ['task'] },
    ],
    ['stops driving', [stored()], [mention], { update: [mention] }],
    [
      'follows a change of the source alone',
      [stored({ source: 'BRANCH' })],
      [title],
      { update: [title] },
    ],
    ['leaves a manual link alone', [stored({ ...byHand, manual: true })], [], {}],
    [
      'lets a manual link drive while the text has the key',
      [stored({ ...byHand, manual: true })],
      [title],
      { update: [title], newlyDriving: ['task'] },
    ],
    [
      'returns a manual link to manual when the key is gone',
      [stored({ manual: true })],
      [],
      { update: [byHand] },
    ],
  ])('%s', (_, before, wanted, expected) => {
    expect(planTaskLinks(before, wanted)).toEqual({ ...nothing, ...expected });
  });
});

describe('limitTaskLinks', () => {
  it('drops mere mentions first, the highest numbers of them', () => {
    const keys = Array.from({ length: 60 }, (_, index) => `WEB-${String(index + 1)}`);
    const links = parsePullRequestTaskLinks({
      projectKey: 'WEB',
      title: 'WEB-900',
      branch: 'main',
      body: keys.join(' '),
      isRevert: false,
      isFork: false,
      isBot: false,
    });
    const kept = limitTaskLinks(links).map(({ number }) => number);
    expect(kept).toHaveLength(MAX_TASK_LINKS);
    expect(kept).toEqual([900, ...Array.from({ length: 49 }, (_, index) => index + 1)]);
  });
});
