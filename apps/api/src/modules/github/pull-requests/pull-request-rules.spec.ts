// UL-326: which event asks for which move. The move on real rows, with the category it starts from:
// test/integration/github-auto-review.int-spec.ts.
import { RepoRulesSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { PullRequestSnapshot } from './pull-request-payload.js';
import { automaticMove, type PullRequestChange } from './pull-request-rules.js';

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
  createdAt: at(1),
  connectedAt: at(3),
  ...fields,
});

describe('automaticMove', () => {
  it.each([
    ['opened, first sight', { action: 'opened', prev: null }],
    ['reopened, first sight', { action: 'reopened', prev: null }],
    ['ready_for_review, first sight', { action: 'ready_for_review', prev: null }],
    ['ready_for_review', { action: 'ready_for_review', prev: DRAFT }],
    ['reopened', { action: 'reopened', prev: CLOSED }],
  ])('moves the driven tasks to review: %s', (_, fields) => {
    expect(automaticMove(change(fields), RULES)).toEqual({
      taskIds: ['driven'],
      from: ['TODO', 'IN_PROGRESS'],
      to: 'REVIEW',
      since: RECEIVED,
    });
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
    ['closed', { action: 'closed', next: CLOSED }],
    ['merged', { action: 'closed', next: MERGED }],
    ['closed, first sight', { action: 'closed', prev: null, next: CLOSED }],
    ['a key added to a draft', { next: DRAFT, links: { driving: ['a'], newlyDriving: ['a'] } }],
    ['no driven task', { action: 'opened', prev: null, links: { driving: [], newlyDriving: [] } }],
  ] satisfies [string, Partial<PullRequestChange>][])('moves nothing: %s', (_, fields) => {
    expect(automaticMove(change(fields), RULES)).toBeNull();
  });

  it.each([
    ['opened', { action: 'opened', prev: null }],
    ['a key added', { action: 'edited', links: { driving: ['a'], newlyDriving: ['a'] } }],
  ])('moves nothing with the rule off: %s', (_, fields) => {
    expect(automaticMove(change(fields), { ...RULES, prOpenedToReview: false })).toBeNull();
    expect(automaticMove(change(fields), { ...RULES, prMergedToDone: false })).not.toBeNull();
  });

  it.each([
    [at(2), null],
    [at(3), ['driven']],
    [at(4), ['driven']],
  ])('on first sight of a push, looks at the age: created at %j', (createdAt, moved) => {
    const move = automaticMove(change({ prev: null, createdAt }), RULES);
    expect(move?.taskIds ?? null).toEqual(moved);
    // How long ago it opened is not known, only that it was after its creation.
    if (move) expect(move.since).toEqual(createdAt);
  });

  it('lets a push that overtook ready_for_review move, unless a person decided since', () => {
    const move = automaticMove(change({ prev: DRAFT, next: record({ headSha: 'b1' }) }), RULES);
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
      expect(automaticMove(change({ ...fields, receivedAt }), RULES)?.since).toEqual(since);
    }
  });

  describe('a key added to a pull request that is open already', () => {
    const links = { driving: ['old', 'added'], newlyDriving: ['added'] };

    it('moves its task only', () => {
      const edit = automaticMove(change({ action: 'edited', links }), RULES);
      expect(edit).toMatchObject({ taskIds: ['added'], to: 'REVIEW', since: RECEIVED });
    });

    it('moves it with the push that overtook the edit', () => {
      const push = automaticMove(change({ links }), RULES);
      expect(push).toMatchObject({ taskIds: ['added'], since: OPEN.githubUpdatedAt });
    });

    it('moves nothing when an older worker may have left the key unlinked', () => {
      expect(automaticMove(change({ links, linksCurrent: false }), RULES)).toBeNull();
      // Getting ready does not depend on what was linked before.
      const ready = change({ prev: DRAFT, links, linksCurrent: false });
      expect(automaticMove(ready, RULES)?.taskIds).toEqual(['old', 'added']);
    });
  });
});
