// UL-322: what is read from a `pull_request` event, and which of two events wins. The same rules on
// real rows: test/integration/github-pull-requests.int-spec.ts.
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { fixtureBody, fixtureIndex } from '../../../../test/fixtures/github-webhooks/send.js';
import {
  NO_EVENT_SEEN,
  nextSnapshot,
  parseCheckSuitePayload,
  parsePullRequestPayload,
  parseReviewPayload,
  type PullRequestSnapshot,
  readRestPullRequest,
  requestedReviewersOf,
  reviewPendingOf,
  sightOf,
  snapshotOf,
} from './pull-request-payload.js';

interface RawEvent {
  repository: Record<string, unknown>;
  pull_request: Record<string, unknown> & {
    user: Record<string, unknown> | null;
    head: Record<string, unknown>;
  };
}

const raw = (name = 'pull-request-opened') =>
  JSON.parse(fixtureBody(name).toString('utf8')) as RawEvent;

function snapshot(change: (event: RawEvent) => void = () => undefined, name?: string) {
  const event = raw(name);
  change(event);
  return snapshotOf(parsePullRequestPayload(event));
}

describe('parsePullRequestPayload', () => {
  it.each(
    Object.entries(fixtureIndex())
      .filter(([, headers]) => headers['x-github-event'] === 'pull_request')
      .map(([name]) => name),
  )('reads %s', (name) => {
    expect(parsePullRequestPayload(raw(name)).pull_request.number).toBe(2);
  });

  it('fails a payload of another shape for good, naming the fields and not their values', () => {
    const event = raw();
    event.pull_request.title = { secret: 'Private title' };
    event.pull_request.html_url = 'javascript:private';
    let error: unknown;
    try {
      parsePullRequestPayload(event);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toBe(
      'Not a pull_request payload: pull_request.title, pull_request.html_url',
    );
    expect(() => parsePullRequestPayload({ action: 'opened' })).toThrow(UnrecoverableError);
    expect(() => parsePullRequestPayload(null)).toThrow(UnrecoverableError);
  });
});

describe('readRestPullRequest (UL-334)', () => {
  const REPOSITORY = { repoId: 186853002, fullName: 'Codertocat/Hello-World', isPrivate: false };

  it('reads what an event of the same moment holds', () => {
    const event = raw();
    const read = readRestPullRequest(REPOSITORY, event.pull_request);
    expect(read && snapshotOf(read)).toEqual(snapshotOf(parsePullRequestPayload(event)));
  });

  it('refuses another repository and another shape', () => {
    const { pull_request: pr } = raw();
    expect(readRestPullRequest({ ...REPOSITORY, repoId: 1 }, pr)).toBeUndefined();
    expect(readRestPullRequest(REPOSITORY, { ...pr, title: null })).toBeUndefined();
    expect(readRestPullRequest(REPOSITORY, null)).toBeUndefined();
  });
});

describe('sightOf (UL-334)', () => {
  const day = (date: number) => new Date(Date.UTC(2026, 0, date));
  const pasted = { movesAt: NO_EVENT_SEEN, githubUpdatedAt: day(5) };

  it('takes the first event of a pasted pull request for first sight, an older one too', () => {
    for (const at of [day(4), day(5), day(6)]) expect(sightOf(pasted, at, day(3))).toBe('first');
    // From before the connection, but nothing newer is known.
    expect(sightOf(pasted, day(5), day(7))).toBe('first');
  });

  it('leaves out one that is older than the record and than the connection', () => {
    expect(sightOf(pasted, day(4), day(5))).toBe('outdated');
  });

  it('knows a record an event has written, by an older worker too', () => {
    for (const movesAt of [day(5), null]) {
      expect(sightOf({ ...pasted, movesAt }, day(4), day(5))).toBe('known');
    }
  });
});

describe('requestedReviewersOf', () => {
  it('reads the people asked for a review and leaves out a team', () => {
    const event = raw('pull-request-review-requested');
    (event.pull_request.requested_reviewers as unknown[]).push({ id: 9, slug: 'core' });
    const parsed = parsePullRequestPayload(event);
    expect(requestedReviewersOf(parsed)).toEqual([{ githubUserId: 5346n, login: 'octocat' }]);
    expect(parsed.requested_reviewer?.id).toBe(5346n);
  });
});

describe('reviewPendingOf', () => {
  it.each([
    ['a person', { requested_reviewers: [{ id: 5, login: 'ann' }] }, true],
    ['a team in the list of people', { requested_reviewers: [{ id: 9, slug: 'core' }] }, true],
    ['a team', { requested_reviewers: [], requested_teams: [{ id: 9 }] }, true],
    ['nobody', { requested_reviewers: [], requested_teams: [] }, false],
    ['nobody, no list of teams', { requested_reviewers: [], requested_teams: undefined }, false],
  ])('%s: %s', (_, asked, pending) => {
    const event = raw('pull-request-review-requested');
    Object.assign(event.pull_request, asked);
    expect(reviewPendingOf(parsePullRequestPayload(event))).toBe(pending);
  });
});

describe('parseReviewPayload', () => {
  it('reads the review and not its text', () => {
    const { review } = parseReviewPayload(raw('pull-request-review-submitted'));
    expect(review).toEqual({
      id: 237895671,
      user: { id: 21031067n },
      state: 'commented',
      submitted_at: new Date('2019-05-15T15:20:38Z'),
    });
  });

  it('fails a payload of another shape for good', () => {
    expect(() => parseReviewPayload(raw())).toThrow(
      new UnrecoverableError('Not a pull_request_review payload: review'),
    );
  });
});

describe('parseCheckSuitePayload', () => {
  const suite = (fields: object) => {
    const event = raw('check-suite-completed') as unknown as { check_suite: object };
    return { ...event, check_suite: { ...event.check_suite, ...fields } };
  };

  it('reads the result, its commit and its pull requests', () => {
    expect(parseCheckSuitePayload(suite({})).check_suite).toEqual({
      id: 118578147,
      head_sha: 'ec26c3e57ca3a959ca5aad62de7213c562f8c821',
      conclusion: 'success',
      updated_at: new Date('2019-05-15T15:21:14Z'),
      pull_requests: [{ number: 2, base: { repo: { id: 186853002n } } }],
    });
  });

  it('refuses a commit that is no hash: it becomes a key', () => {
    expect(() => parseCheckSuitePayload(suite({ head_sha: '__proto__' }))).toThrow(
      new UnrecoverableError('Not a check_suite payload: check_suite.head_sha'),
    );
  });
});

describe('snapshotOf', () => {
  it('leaves out the description, which is read but never stored', () => {
    expect(parsePullRequestPayload(raw()).pull_request.body).toMatch(/simple change/);
    expect(JSON.stringify(Object.values(snapshot()).map(String))).not.toMatch(/simple change/);
  });

  it('reads an open pull request', () => {
    expect(snapshot()).toEqual({
      title: 'Update the README with new information.',
      url: 'https://github.com/Codertocat/Hello-World/pull/2',
      authorLogin: 'Codertocat',
      authorGithubId: 21031067n,
      state: 'OPEN',
      draft: false,
      headRef: 'changes',
      headSha: raw().pull_request.head.sha,
      baseRef: 'master',
      isRevert: false,
      isFork: false,
      isBot: false,
      githubUpdatedAt: new Date('2019-05-15T15:20:33Z'),
    });
  });

  it('tells a merge from a close', () => {
    expect(snapshot(undefined, 'pull-request-closed-merged').state).toBe('MERGED');
    expect(snapshot(undefined, 'pull-request-closed-unmerged').state).toBe('CLOSED');
  });

  it.each<[string, (event: RawEvent) => void, Partial<PullRequestSnapshot>]>([
    ['a draft', (e) => (e.pull_request.draft = true), { draft: true }],
    ['a fork', (e) => (e.pull_request.head.repo = { id: 99 }), { isFork: true }],
    ['a deleted fork', (e) => (e.pull_request.head.repo = null), { isFork: true }],
    ['a Revert title', (e) => (e.pull_request.title = 'Revert "WEB-1"'), { isRevert: true }],
    ['a Revert branch', (e) => (e.pull_request.head.ref = 'revert-7-x'), { isRevert: true }],
    ['a bot', (e) => (e.pull_request.user!.type = 'Bot'), { isBot: true }],
    [
      'a deleted account',
      (e) => (e.pull_request.user = null),
      { authorLogin: null, authorGithubId: null, isBot: false },
    ],
    [
      'a title longer than its column',
      (e) => (e.pull_request.title = 'x'.repeat(1001)),
      { title: 'x'.repeat(1000) },
    ],
  ])('recognizes %s', (_label, change, expected) => {
    expect(snapshot(change)).toMatchObject(expected);
  });
});

describe('nextSnapshot', () => {
  const at = (second: number, fields: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
    ...snapshot(),
    githubUpdatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
    ...fields,
  });

  it('takes a newer event and drops an older one', () => {
    const newer = at(2, { title: 'new' });
    expect(nextSnapshot(at(1), newer, 'edited')).toEqual(newer);
    expect(nextSnapshot(newer, at(1), 'edited')).toBeNull();
  });

  it('takes an event of the same second', () => {
    const push = at(1, { headSha: 'b'.repeat(40) });
    expect(nextSnapshot(at(1), push, 'synchronize')).toEqual(push);
  });

  it('takes an event applied before only when the record is older, made anew since', () => {
    const event = at(2, { title: 'retried' });
    expect(nextSnapshot(at(2), event, 'edited', true)).toBeNull();
    expect(nextSnapshot(at(3), event, 'edited', true)).toBeNull();
    expect(nextSnapshot(at(1), event, 'edited', true)).toEqual(event);
  });

  it('never puts `opened` over an event of the same second', () => {
    expect(nextSnapshot(at(1, { title: 'edited' }), at(1), 'opened')).toBeNull();
  });

  it('never undoes a merge', () => {
    const merged = at(1, { state: 'MERGED' });
    for (const action of ['synchronize', 'closed', 'reopened']) {
      expect(nextSnapshot(merged, at(1, { state: 'OPEN' }), action)).toBeNull();
      expect(nextSnapshot(merged, at(1, { state: 'CLOSED' }), action)).toBeNull();
      expect(nextSnapshot(merged, at(2, { title: 'later' }), action)).toMatchObject({
        title: 'later',
        state: 'MERGED',
      });
    }
  });

  it('opens a closed one in the same second only for `reopened`', () => {
    const closed = at(1, { state: 'CLOSED' });
    expect(nextSnapshot(closed, at(1), 'edited')).toBeNull();
    expect(nextSnapshot(closed, at(1), 'reopened')).toMatchObject({ state: 'OPEN' });
    expect(nextSnapshot(closed, at(2), 'edited')).toMatchObject({ state: 'OPEN' });
  });
});
