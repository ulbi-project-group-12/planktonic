// UL-326, UL-327, UL-328, UL-204: which event asks for which move. The move on real rows, with the
// category it starts from: test/integration/github-auto-{review,done,back,request}.int-spec.ts.
import { RepoRulesSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { PrState } from '../../../generated/prisma/client.js';
import type { PullRequestSnapshot } from './pull-request-payload.js';
import {
  automaticMoves,
  isFinished,
  isGivenUp,
  type PullRequestChange,
} from './pull-request-rules.js';

const at = (second: number) => new Date(`2026-01-01T00:00:0${String(second)}Z`);
const RECEIVED = new Date('2026-01-01T00:01:00Z');
const RULES = RepoRulesSchema.parse({});

const record = (change: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  title: 'WEB-1',
  url: 'https://github.com/acme/web/pull/2',
  authorLogin: 'octocat',
  authorGithubId: 1n,
  state: 'OPEN',
  draft: false,
  headRef: 'feature',
  headSha: 'a1',
  baseRef: 'main',
  isRevert: false,
  isFork: false,
  isBot: false,
  githubUpdatedAt: at(5),
  ...change,
});

const OPEN = record();
const DRAFT = record({ draft: true });
const CLOSED = record({ state: 'CLOSED' });
const MERGED = record({ state: 'MERGED' });

/** A push to an open pull request that was ready already; `driven` is its task. */
const change = (fields: Partial<PullRequestChange> = {}): PullRequestChange => ({
  action: 'synchronize',
  receivedAt: RECEIVED,
  prev: OPEN,
  next: OPEN,
  links: { driving: ['driven'], newlyDriving: [] },
  linksCurrent: true,
  reviewerAdded: false,
  reviewPending: false,
  createdAt: at(1),
  mergedAt: null,
  connectedAt: at(3),
  ...fields,
});

describe('automaticMoves', () => {
  it.each([
    ['opened, first sight', { action: 'opened', prev: null }],
    ['reopened, first sight', { action: 'reopened', prev: null }],
    ['ready_for_review, first sight', { action: 'ready_for_review', prev: null }],
    ['ready_for_review', { action: 'ready_for_review', prev: DRAFT }],
    ['reopened', { action: 'reopened', prev: CLOSED }],
  ])('moves the driven tasks to review: %s', (_, fields) => {
    expect(automaticMoves(change(fields), RULES)).toEqual([
      { taskIds: ['driven'], from: ['TODO', 'IN_PROGRESS'], to: 'REVIEW', since: RECEIVED },
    ]);
  });

  it.each([
    ['a push', {}],
    // Of the same second as the push that showed it first.
    ['ready_for_review, known already', { action: 'ready_for_review' }],
    ['an edit without a new key', { action: 'edited' }],
    ['a request for a review', { action: 'review_requested' }],
    ['opened as a draft', { action: 'opened', prev: null, next: DRAFT }],
    ['converted_to_draft', { action: 'converted_to_draft', next: DRAFT }],
    ['reopened as a draft', { action: 'reopened', prev: CLOSED, next: DRAFT }],
    ['closed, first sight', { action: 'closed', prev: null, next: CLOSED }],
    ['a key added to a draft', { next: DRAFT, links: { driving: ['a'], newlyDriving: ['a'] } }],
    ['no driven task', { action: 'opened', prev: null, links: { driving: [], newlyDriving: [] } }],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMoves(change(fields), RULES)).toEqual([]);
  });

  it.each([
    ['opened', { action: 'opened', prev: null }],
    ['a key added', { action: 'edited', links: { driving: ['a'], newlyDriving: ['a'] } }],
  ])('moves nothing with the rule off: %s', (_, fields) => {
    expect(automaticMoves(change(fields), { ...RULES, prOpenedToReview: false })).toEqual([]);
    expect(automaticMoves(change(fields), { ...RULES, prMergedToDone: false })).not.toEqual([]);
  });

  it.each([
    [at(2), null],
    [at(3), ['driven']],
    [at(4), ['driven']],
  ])('on first sight of a push, looks at the age: created at %j', (createdAt, moved) => {
    const [move] = automaticMoves(change({ prev: null, createdAt }), RULES);
    expect(move?.taskIds ?? null).toEqual(moved);
    // How long ago it opened is not known, only that it was after its creation.
    if (move) expect(move.since).toEqual(createdAt);
  });

  it('lets a push that overtook ready_for_review move, unless a person decided since', () => {
    const [move] = automaticMoves(change({ prev: DRAFT, next: record({ headSha: 'b1' }) }), RULES);
    expect(move).toMatchObject({ taskIds: ['driven'], since: DRAFT.githubUpdatedAt });
  });

  it.each([
    ['on time', 60, new Date('2026-01-01T00:01:05Z')],
    ['late', 61, at(5)],
  ])('counts from the change itself when the delivery is %s', (_, seconds, since) => {
    const receivedAt = new Date(at(5).getTime() + seconds * 1000);
    for (const fields of [
      { action: 'reopened', prev: CLOSED },
      { action: 'edited', links: { driving: ['a'], newlyDriving: ['a'] } },
    ]) {
      expect(automaticMoves(change({ ...fields, receivedAt }), RULES)[0]?.since).toEqual(since);
    }
  });

  describe('a key added to a pull request that is open already', () => {
    const links = { driving: ['old', 'added'], newlyDriving: ['added'] };

    it('moves its task only', () => {
      const [edit] = automaticMoves(change({ action: 'edited', links }), RULES);
      expect(edit).toMatchObject({ taskIds: ['added'], to: 'REVIEW', since: RECEIVED });
    });

    it('moves it with the push that overtook the edit', () => {
      const [push] = automaticMoves(change({ links }), RULES);
      expect(push).toMatchObject({ taskIds: ['added'], since: OPEN.githubUpdatedAt });
    });

    it('moves nothing when an older worker may have left the key unlinked', () => {
      expect(automaticMoves(change({ links, linksCurrent: false }), RULES)).toEqual([]);
      // Getting ready does not depend on what was linked before.
      const ready = change({ prev: DRAFT, links, linksCurrent: false });
      expect(automaticMoves(ready, RULES)[0]?.taskIds).toEqual(['old', 'added']);
    });
  });
});

/** The merge of an open pull request. */
const merge = (fields: Partial<PullRequestChange> = {}) =>
  change({ action: 'closed', next: MERGED, mergedAt: at(4), ...fields });

const DONE = {
  taskIds: ['driven'],
  from: ['TODO', 'IN_PROGRESS', 'REVIEW'],
  to: 'DONE',
  onlyIf: isFinished,
};

describe('automaticMoves to done (UL-327)', () => {
  it.each([
    ['of an open one', {}],
    ['of a draft', { prev: DRAFT }],
    ['of a closed one, its reopening lost', { prev: CLOSED }],
    ['on first sight', { prev: null }],
    // An older worker may have written the record: the driven tasks are those of this event.
    ['with links that may be behind', { linksCurrent: false }],
  ])('asks for it with a merge %s', (_, fields) => {
    expect(automaticMoves(merge(fields), RULES)).toEqual([{ ...DONE, since: at(4) }]);
  });

  it('asks for it when an open one is given up, but never against a person', () => {
    for (const prev of [OPEN, DRAFT]) {
      const closed = change({ action: 'closed', prev, next: CLOSED });
      expect(automaticMoves(closed, RULES)).toContainEqual({ ...DONE, since: new Date(0) });
    }
  });

  const added = { driving: ['a'], newlyDriving: ['a'] };
  it.each([
    ['an edit of a merged one', { action: 'edited', prev: MERGED, next: MERGED, mergedAt: at(4) }],
    [
      'a key added to a merged one',
      { action: 'edited', prev: MERGED, next: MERGED, mergedAt: at(4), links: added },
    ],
    ['an edit of a closed one', { action: 'edited', prev: CLOSED, next: CLOSED }],
    ['a key added to a closed one', { action: 'edited', prev: CLOSED, next: CLOSED, links: added }],
    ['a merge without a driven task', { next: MERGED, links: { driving: [], newlyDriving: [] } }],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMoves(change(fields), RULES)).toEqual([]);
  });

  it('has its own switch', () => {
    const closed = change({ action: 'closed', next: CLOSED });
    for (const event of [merge(), closed]) {
      const to = (rules: Partial<typeof RULES>) =>
        automaticMoves(event, { ...RULES, ...rules }).map((move) => move.to);
      expect(to({ prMergedToDone: false })).not.toContain('DONE');
      expect(to({ prOpenedToReview: false })).toEqual(['DONE']);
    }
  });

  it.each([
    [at(2), null],
    [at(3), at(3)],
    [at(4), at(4)],
    [null, null],
  ])('on first sight of an edit, looks at the merge: merged at %j', (mergedAt, since) => {
    const edit = merge({ action: 'edited', prev: null, mergedAt });
    expect(automaticMoves(edit, RULES)[0]?.since ?? null).toEqual(since);
  });

  it('counts from the merge when an edit overtook its event', () => {
    const edit = { action: 'edited', prev: record({ githubUpdatedAt: at(1) }) };
    expect(automaticMoves(merge(edit), RULES)[0]?.since).toEqual(at(4));
    expect(automaticMoves(merge({ ...edit, mergedAt: null }), RULES)[0]?.since).toEqual(at(1));
  });

  it('counts from its event when that does not say when it merged', () => {
    expect(automaticMoves(merge({ mergedAt: null }), RULES)[0]?.since).toEqual(RECEIVED);
    const late = new Date(at(5).getTime() + 61_000);
    expect(automaticMoves(merge({ mergedAt: null, receivedAt: late }), RULES)[0]?.since).toEqual(
      at(5),
    );
  });
});

describe('automaticMoves back to in progress (UL-328)', () => {
  const BACK = {
    taskIds: ['driven'],
    from: ['REVIEW'],
    to: 'IN_PROGRESS',
    since: null,
    onlyIf: isGivenUp,
  };
  const closed = (fields: Partial<PullRequestChange> = {}) =>
    change({ action: 'closed', next: CLOSED, ...fields });
  const back = (event: PullRequestChange, rules = RULES) =>
    automaticMoves(event, rules).filter(({ to }) => to === 'IN_PROGRESS');

  it.each([
    ['closed', {}],
    ['a draft closed', { prev: DRAFT, next: record({ state: 'CLOSED', draft: true }) }],
    ['an edit that overtook the close', { action: 'edited' }],
    // Its late delivery: what a person did since is seen in the history of the task.
    ['closed long ago', { receivedAt: new Date('2026-01-09T00:00:00Z') }],
  ])('asks for it: %s', (_, fields) => {
    expect(back(closed(fields))).toEqual([BACK]);
  });

  it.each([
    ['merged', { next: MERGED, mergedAt: at(4) }],
    ['closed, first sight', { prev: null }],
    ['an edit of a closed one', { action: 'edited', prev: CLOSED }],
    ['closed, a merge that is final in the record', { prev: MERGED, next: MERGED }],
    ['converted_to_draft', { action: 'converted_to_draft', next: DRAFT }],
    ['a push', { action: 'synchronize', next: OPEN }],
    ['reopened', { action: 'reopened', prev: CLOSED, next: OPEN }],
    ['closed, it only links the task', { links: { driving: [], newlyDriving: [] } }],
    ['closed before the connection', { connectedAt: at(6) }],
  ] satisfies [string, Partial<PullRequestChange>][])('never asks for it: %s', (_, fields) => {
    expect(back(closed(fields))).toEqual([]);
  });

  it('has the switch of the move it undoes', () => {
    expect(back(closed(), { ...RULES, prOpenedToReview: false })).toEqual([]);
    expect(back(closed(), { ...RULES, prMergedToDone: false })).toEqual([BACK]);
  });
});

describe('a key added after the end, by an edit that comes before `closed`', () => {
  const links = { driving: ['old', 'added'], newlyDriving: ['added'] };

  it.each([
    ['merged', { next: MERGED, mergedAt: at(4) }],
    ['closed', { next: CLOSED }],
  ])('moves only the tasks it drove before: %s', (_, fields) => {
    const tasks = (action: string) =>
      automaticMoves(change({ ...fields, action, links }), RULES).map(({ taskIds }) => taskIds);
    expect(new Set(tasks('edited').flat())).toEqual(new Set(['old']));
    // `closed` carries the text as it was at the end.
    expect(new Set(tasks('closed').flat())).toEqual(new Set(['old', 'added']));
  });
});

describe('a change from before the connection', () => {
  const connectedAt = at(6);
  const added = { driving: ['a'], newlyDriving: ['a'] };

  it.each([
    ['opened, first sight', { action: 'opened', prev: null }],
    ['reopened, first sight', { action: 'reopened', prev: null }],
    ['ready_for_review, after its waiting opened', { action: 'ready_for_review', prev: DRAFT }],
    ['a key added', { action: 'edited', links: added }],
    ['merged, first sight', { action: 'closed', prev: null, next: MERGED, mergedAt: at(5) }],
    ['merged, after its waiting opened', { action: 'closed', next: MERGED, mergedAt: at(5) }],
    ['merged, the time not given', { action: 'closed', next: MERGED }],
    ['closed', { action: 'closed', next: CLOSED }],
    [
      'merged, shown by an edit since',
      {
        action: 'edited',
        next: record({ state: 'MERGED', githubUpdatedAt: at(7) }),
        mergedAt: at(5),
      },
    ],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMoves(change({ ...fields, connectedAt }), RULES)).toEqual([]);
    expect(automaticMoves(change({ ...fields, connectedAt: at(5) }), RULES)).not.toEqual([]);
  });
});

describe('automaticMoves on a review request (UL-204)', () => {
  const ONLY = { ...RULES, prOpenedToReview: false, reviewRequestedToReview: true };
  const BOTH = { ...RULES, reviewRequestedToReview: true };
  const asked = (fields: Partial<PullRequestChange> = {}) =>
    change({ action: 'review_requested', reviewerAdded: true, ...fields });
  const MOVE = { taskIds: ['driven'], from: ['TODO', 'IN_PROGRESS'], to: 'REVIEW' };

  it('is off unless the connection says so', () => {
    expect(automaticMoves(asked(), RULES)).toEqual([]);
  });

  it.each([
    ['asked', {}, RECEIVED],
    ['asked, first sight', { prev: null }, RECEIVED],
    // Only the list tells: the time of the request is unknown, after the last record.
    [
      'a push that overtook the request',
      { action: 'synchronize', prev: record({ githubUpdatedAt: at(4) }) },
      at(4),
    ],
    [
      'a removal that shows another name first',
      { action: 'review_request_removed', prev: record({ githubUpdatedAt: at(4) }) },
      at(4),
    ],
    ['the opening with reviewers', { action: 'opened', prev: null, createdAt: at(4) }, at(4)],
    [
      'a new one first seen by a push',
      { action: 'synchronize', prev: null, createdAt: at(3) },
      at(3),
    ],
  ] satisfies [string, Partial<PullRequestChange>, Date][])('moves: %s', (_, fields, since) => {
    expect(automaticMoves(asked(fields), ONLY)).toEqual([{ ...MOVE, since }]);
  });

  it.each([
    ['nobody new, whatever the action says', { reviewerAdded: false }],
    ['a draft', { next: DRAFT }],
    ['a closed one', { next: CLOSED, prev: CLOSED }],
    ['a merged one', { next: MERGED, prev: MERGED }],
    ['only a link', { links: { driving: [], newlyDriving: [] } }],
    ['an old one first seen by a push', { action: 'synchronize', prev: null }],
    ['an old one first seen open', { action: 'opened', prev: null }],
    ['from before the connection', { connectedAt: at(6) }],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMoves(asked(fields), ONLY)).toEqual([]);
  });

  it.each([
    // The draft may have carried the names: nothing says that anybody was asked now.
    ['first seen getting ready', { action: 'ready_for_review', prev: null, createdAt: at(4) }],
    // A push of the same second as a removal brings the name back.
    ['a push of the second of the record', { action: 'synchronize', prev: OPEN }],
    ['an edit of that second', { action: 'edited', prev: OPEN }],
  ] satisfies [string, Partial<PullRequestChange>][])('does not count a name: %s', (_, fields) => {
    expect(automaticMoves(asked(fields), ONLY)).toEqual([]);
  });

  it('counts a request of the second of the record', () => {
    expect(automaticMoves(asked({ prev: OPEN }), ONLY)).toEqual([{ ...MOVE, since: RECEIVED }]);
  });

  const reopened = (fields: Partial<PullRequestChange> = {}) =>
    change({ action: 'reopened', prev: CLOSED, reviewPending: true, ...fields });
  const EARLIER = record({ githubUpdatedAt: at(4) });

  it.each([
    ['reopened', {}, RECEIVED],
    ['reopened before the close came', { prev: EARLIER }, RECEIVED],
    ['reopened in the second of the close', { prev: CLOSED }, RECEIVED],
    ['reopened, first sight of an old one', { prev: null }, RECEIVED],
    ['shown by a push that overtook it', { action: 'synchronize' }, at(5)],
  ] satisfies [string, Partial<PullRequestChange>, Date][])(
    'moves again with a review still asked for: %s',
    (_, fields, since) => {
      expect(automaticMoves(reopened(fields), ONLY)).toEqual([{ ...MOVE, since }]);
    },
  );

  it.each([
    ['nobody is asked', { reviewPending: false }],
    ['a draft', { next: DRAFT }],
    ['a push to an open one', { action: 'synchronize', prev: EARLIER }],
    ['a draft made ready', { action: 'ready_for_review', prev: DRAFT }],
    ['before the connection', { connectedAt: at(6) }],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMoves(reopened(fields), ONLY)).toEqual([]);
  });

  it('moves nothing on a reopening with the rule off', () => {
    expect(automaticMoves(reopened(), { ...RULES, prOpenedToReview: false })).toEqual([]);
  });

  it('asks twice for one task when both rules see the opening', () => {
    const moves = automaticMoves(asked({ action: 'opened', prev: null, createdAt: at(4) }), BOTH);
    expect(moves.map(({ taskIds, to }) => [taskIds, to])).toEqual([
      [['driven'], 'REVIEW'],
      [['driven'], 'REVIEW'],
    ]);
  });

  it('counts from the request, not from the earlier event, when both rules apply', () => {
    // The request overtook `ready_for_review`.
    const moves = automaticMoves(asked({ prev: DRAFT }), BOTH);
    expect(moves.map(({ since }) => since)).toEqual([at(5), RECEIVED]);
  });

  it.each([
    ['neither switch', false, false, []],
    ['the opening alone', true, false, ['IN_PROGRESS']],
    ['the request alone', false, true, ['IN_PROGRESS']],
    ['both', true, true, ['IN_PROGRESS']],
  ])('takes the task back after a close with %s', (_, prOpenedToReview, requested, to) => {
    const rules = { ...RULES, prOpenedToReview, reviewRequestedToReview: requested };
    const closed = change({ action: 'closed', next: CLOSED });
    const back = automaticMoves(closed, { ...rules, prMergedToDone: false });
    expect(back.map((move) => move.to)).toEqual(to);
  });
});

describe('isFinished', () => {
  it.each([
    [['MERGED'], true],
    [['MERGED', 'MERGED'], true],
    [['MERGED', 'CLOSED'], true],
    [['MERGED', 'OPEN'], false],
    [['MERGED', 'MERGED', 'OPEN'], false],
    [['OPEN'], false],
    [['CLOSED', 'CLOSED'], false],
    [[], false],
  ] satisfies [PrState[], boolean][])('%j: %s', (states, finished) => {
    expect(isFinished(states)).toBe(finished);
  });
});

describe('isGivenUp', () => {
  it.each([
    [['CLOSED'], true],
    [['CLOSED', 'CLOSED'], true],
    [['CLOSED', 'OPEN'], false],
    [['CLOSED', 'MERGED'], false],
    [['OPEN'], false],
    // Not even the one that was closed: then something is wrong, and the task stays.
    [[], false],
  ] satisfies [PrState[], boolean][])('%j: %s', (states, givenUp) => {
    expect(isGivenUp(states)).toBe(givenUp);
    expect(givenUp && isFinished(states)).toBe(false);
  });
});
