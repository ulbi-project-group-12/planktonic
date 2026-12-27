// UL-323: the verdicts, the review requests and the checks of a pull request, whatever the order of
// their events. The same on real rows: test/integration/github-pull-request-status.int-spec.ts.
import { describe, expect, it } from 'vitest';
import {
  addsReviewer,
  type CiSuites,
  CiSuitesSchema,
  ciStateOf,
  MAX_REVIEW_REQUESTS,
  MAX_REVIEWERS,
  MAX_SUITES,
  mergeReview,
  mergeSuites,
  nextReviewRequests,
  type Review,
  type ReviewRequestsEvent,
  type Reviews,
  ReviewsSchema,
  reviewStateOf,
} from './pull-request-status.js';

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

/** Every order of the items. */
function orders<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, index) =>
    orders(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest]),
  );
}

const review = (
  state: Review['state'],
  second: number,
  { user = 7, id = second }: { user?: number; id?: number } = {},
): Review => ({ id, userId: BigInt(user), state, submittedAt: at(second) });

const reviewed = (reviews: Review[]) => reviews.reduce<Reviews>(mergeReview, {});

describe('the verdict of the reviewers', () => {
  it.each<[string, Review[], ReturnType<typeof reviewStateOf>]>([
    ['nobody reviewed', [], null],
    ['one approves', [review('approved', 1)], 'APPROVED'],
    [
      'one approves, one asks for changes',
      [review('approved', 2), review('changes_requested', 1, { user: 8 })],
      'CHANGES_REQUESTED',
    ],
    [
      'the one who asked for changes approves later',
      [review('changes_requested', 1), review('approved', 2)],
      'APPROVED',
    ],
    ['a comment after an approval', [review('approved', 1), review('commented', 2)], 'APPROVED'],
    ['only a comment', [review('commented', 1)], null],
    [
      'a dismissed approval',
      [review('approved', 1), review('dismissed', 1), review('commented', 2)],
      null,
    ],
    [
      'the older of two reviews is dismissed',
      [review('changes_requested', 1), review('dismissed', 1), review('approved', 2)],
      'APPROVED',
    ],
    [
      'the newer of two reviews is dismissed',
      [review('changes_requested', 1), review('approved', 2), review('dismissed', 2)],
      null,
    ],
    [
      'two reviews of one second: the higher id is the later',
      [review('changes_requested', 1, { id: 5 }), review('approved', 1, { id: 6 })],
      'APPROVED',
    ],
  ])('%s, in every order and twice', (_, reviews, state) => {
    for (const order of orders(reviews)) {
      const once = reviewed(order);
      expect(once).toEqual(reviewed(reviews));
      expect(reviewStateOf(once)).toBe(state);
      expect(reviewed([...order, ...order])).toEqual(once);
      expect(ReviewsSchema.parse(JSON.parse(JSON.stringify(once)))).toEqual(once);
    }
  });

  it('never says APPROVED at the limit, also when a request for changes was cut', () => {
    const crowd = (state: Review['state'], second: number) =>
      Array.from({ length: MAX_REVIEWERS }, (_, index) =>
        review(state, second, { user: 100 + index, id: second * 1000 + index }),
      );
    // Person 7 asked for changes first, and a hundred others did later.
    const cut = reviewed([review('changes_requested', 1), ...crowd('changes_requested', 2)]);
    expect(cut['7']).toBeUndefined();
    expect(reviewStateOf(crowd('approved', 3).reduce(mergeReview, cut))).toBeNull();
    expect(reviewStateOf(reviewed(crowd('approved', 3).slice(1)))).toBe('APPROVED');
  });

  it('keeps a dismissed review at the limit, so its late event does not bring it back', () => {
    const approvals = Array.from({ length: MAX_REVIEWERS }, (_, index) =>
      review('approved', 2, { user: 100 + index }),
    );
    const reviews = reviewed([
      review('dismissed', 1),
      ...approvals,
      review('changes_requested', 1),
    ]);
    expect(reviews['7']?.verdict?.state).toBe('DISMISSED');
    expect(reviewStateOf(reviews)).toBeNull();
  });

  it('keeps a bounded number of reviewers, those that decide the state first', () => {
    const crowd = Array.from({ length: MAX_REVIEWERS + 20 }, (_, index) =>
      review('commented', 10 + index, { user: 100 + index }),
    );
    const reviews = reviewed([
      review('approved', 1),
      review('changes_requested', 2, { user: 8 }),
      ...crowd,
    ]);
    expect(Object.keys(reviews)).toHaveLength(MAX_REVIEWERS);
    expect(reviewStateOf(reviews)).toBe('CHANGES_REQUESTED');
    expect(reviews['7']?.verdict?.state).toBe('APPROVED');
    // Of the others the latest stay.
    expect(reviews[String(100 + MAX_REVIEWERS + 19)]).toBeDefined();
    expect(reviews['100']).toBeUndefined();
  });
});

describe('addsReviewer', () => {
  const [ann, bob] = [
    { githubUserId: 1n, login: 'ann' },
    { githubUserId: 2n, login: 'bob' },
  ];

  it.each([
    ['the first one', [], [ann], true],
    ['one more', [ann], [ann, bob], true],
    ['another one in place of the first', [ann], [bob], true],
    ['the same', [ann], [ann], false],
    ['a new login of the same person', [ann], [{ ...ann, login: 'anne' }], false],
    ['one less', [ann, bob], [ann], false],
    ['nobody', [ann], [], false],
  ])('%s', (_, stored, next, added) => {
    expect(addsReviewer(stored, next)).toBe(added);
  });
});

describe('nextReviewRequests', () => {
  const person = (id: number, login = `user-${String(id)}`) => ({
    githubUserId: BigInt(id),
    login,
  });
  const next = (
    listed: ReturnType<typeof person>[],
    event: Partial<ReviewRequestsEvent> = {},
    stored: ReturnType<typeof person>[] = [],
  ) =>
    nextReviewRequests(stored, {
      listed,
      unrequested: null,
      at: at(2),
      sameSecond: false,
      reviews: {},
      ...event,
    });

  it('takes the list of a newer event as it is', () => {
    expect(next([person(8)], {}, [person(7)])).toEqual([person(8)]);
    expect(next([], {}, [person(7)])).toEqual([]);
  });

  it('leaves out who has reviewed since, also in the same second', () => {
    for (const second of [2, 3]) {
      const reviews = reviewed([review('commented', second)]);
      expect(next([person(7), person(8)], { reviews })).toEqual([person(8)]);
    }
  });

  it('keeps who is asked again after a review', () => {
    expect(next([person(7)], { reviews: reviewed([review('approved', 1)]) })).toEqual([person(7)]);
  });

  it('joins the lists of one second, with the newest login', () => {
    const joined = next([person(7, 'renamed')], { sameSecond: true }, [person(7), person(8)]);
    expect(joined).toEqual([person(7, 'renamed'), person(8)]);
  });

  it('drops the one whose request the event takes back, in either order of one second', () => {
    const removed = { unrequested: 7n, sameSecond: true };
    expect(next([person(8)], removed, [person(7), person(8)])).toEqual([person(8)]);
    expect(next([person(8)], { sameSecond: true }, next([], removed, [person(7)]))).toEqual([
      person(8),
    ]);
  });

  it('keeps one row per person and a bounded number', () => {
    const many = Array.from({ length: MAX_REVIEW_REQUESTS + 5 }, (_, index) => person(index + 1));
    expect(next([person(1), ...many])).toHaveLength(MAX_REVIEW_REQUESTS);
    expect(next([person(7), person(7)])).toHaveLength(1);
  });
});

const HEAD = 'a1';
type Result = [conclusion: string, second: number, id?: number, sha?: string];
const finished = (results: Result[], headSha = HEAD) =>
  results.reduce<CiSuites>(
    (suites, [conclusion, second, id = 1, sha = HEAD]) =>
      mergeSuites(suites, headSha, [{ id, headSha: sha, conclusion, updatedAt: at(second) }]),
    {},
  );

describe('the state of the checks', () => {
  it.each<[string, Result[], ReturnType<typeof ciStateOf>]>([
    ['nothing finished', [], null],
    ['a pass', [['success', 1]], 'SUCCESS'],
    ...['failure', 'timed_out', 'action_required', 'startup_failure'].map(
      (conclusion): [string, Result[], 'FAILURE'] => [
        `${conclusion} next to a pass`,
        [
          [conclusion, 1, 1],
          ['success', 2, 2],
        ],
        'FAILURE',
      ],
    ),
    ...['cancelled', 'stale', 'new_conclusion'].map((conclusion): [string, Result[], 'NEUTRAL'] => [
      `${conclusion} next to a pass`,
      [
        [conclusion, 1, 1],
        ['success', 2, 2],
      ],
      'NEUTRAL',
    ]),
    [
      'skipped and neutral next to a pass',
      [
        ['skipped', 1, 1],
        ['neutral', 1, 3],
        ['success', 2, 2],
      ],
      'SUCCESS',
    ],
    ['only skipped', [['skipped', 1]], 'NEUTRAL'],
    [
      'a re-run that passes',
      [
        ['failure', 1],
        ['success', 2],
      ],
      'SUCCESS',
    ],
    [
      'a re-run that fails',
      [
        ['success', 1],
        ['failure', 2],
      ],
      'FAILURE',
    ],
    [
      'two results of one suite in one second: the worse one',
      [
        ['success', 1],
        ['failure', 1],
      ],
      'FAILURE',
    ],
    ['a pass of another commit', [['success', 1, 1, 'b2']], null],
    [
      'a pass of another commit next to a failure of this one',
      [
        ['failure', 1, 1],
        ['success', 2, 2, 'b2'],
      ],
      'FAILURE',
    ],
  ])('%s, in every order and twice', (_, results, state) => {
    for (const order of orders(results)) {
      const once = finished(order);
      expect(once).toEqual(finished(results));
      expect(ciStateOf(once, HEAD)).toBe(state);
      expect(finished([...order, ...order])).toEqual(once);
      expect(CiSuitesSchema.parse(JSON.parse(JSON.stringify(once)))).toEqual(once);
    }
  });

  it('knows the result of the next commit once that is the head', () => {
    const suites = finished([
      ['failure', 1],
      ['success', 2, 2, 'b2'],
    ]);
    expect([ciStateOf(suites, HEAD), ciStateOf(suites, 'b2')]).toEqual(['FAILURE', 'SUCCESS']);
  });

  it('keeps the head and the three newest other commits', () => {
    const others = ['b1', 'b2', 'b3', 'b4'].map((sha, index): Result => [
      'success',
      2 + index,
      1,
      sha,
    ]);
    const suites = finished([['success', 1], ...others]);
    expect(Object.keys(suites).sort()).toEqual([HEAD, 'b2', 'b3', 'b4']);
  });

  it.each([
    ['failure', 'FAILURE'],
    ['cancelled', 'NEUTRAL'],
    // One could have been cut.
    ['success', 'NEUTRAL'],
  ])(
    'keeps a bounded number of suites, the worst first, and is never SUCCESS there: %s',
    (conclusion, state) => {
      const quiet = Array.from({ length: MAX_SUITES + 5 }, (_, index): Result => [
        'skipped',
        2,
        10 + index,
      ]);
      const suites = finished([[conclusion, 1], ...quiet]);
      expect(Object.keys(suites[HEAD]!)).toHaveLength(MAX_SUITES);
      expect(suites[HEAD]!['1']?.conclusion).toBe(conclusion);
      expect(ciStateOf(suites, HEAD)).toBe(state);
    },
  );

  it('does not turn SUCCESS after a cancelled suite was cut and the others passed again', () => {
    const all = (conclusion: string, second: number) =>
      Array.from({ length: MAX_SUITES }, (_, index): Result => [conclusion, second, 10 + index]);
    const suites = finished([['cancelled', 1], ...all('failure', 2), ...all('success', 3)]);
    expect(suites[HEAD]!['1']).toBeUndefined();
    expect(ciStateOf(suites, HEAD)).toBe('NEUTRAL');
    expect(ciStateOf(finished(all('success', 3).slice(1)), HEAD)).toBe('SUCCESS');
  });
});
