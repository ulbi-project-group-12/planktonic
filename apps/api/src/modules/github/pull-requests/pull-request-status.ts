// What the reviewers and the checks say about a pull request (UL-323). Pure: the rows are written
// in `pull-request-status.repository.ts`.
//
// GitHub promises no order between `pull_request`, `pull_request_review` and `check_suite`, and its
// times have whole seconds. So every rule here gives the same result in any order and when an event
// is applied twice: a retry needs no guard of its own.
import { z } from 'zod';
import type { PrCiState, PrReviewState } from '../../../generated/prisma/client.js';

/**
 * On a public repository anybody can review. A record at a limit can have lost an entry, so from
 * there on it never says APPROVED or SUCCESS.
 */
export const MAX_REVIEWERS = 100;
/** GitHub itself allows 15. */
export const MAX_REVIEW_REQUESTS = 50;
/** One workflow run is one suite. */
export const MAX_SUITES = 100;
/** Commits whose suites are kept besides the head: the next one can finish before its push comes. */
export const MAX_OTHER_COMMITS = 3;

const newestFirst = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);

const VerdictSchema = z.object({
  state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']),
  reviewId: z.int(),
  submittedAt: z.iso.datetime(),
});

/** `pull_requests.reviews`, by GitHub user id. */
export const ReviewsSchema = z.record(
  z.string(),
  z.object({
    /** Null while the person has only commented. */
    verdict: VerdictSchema.nullable(),
    /** The last review of any kind: it answers the requests made up to then. */
    lastSubmittedAt: z.iso.datetime(),
  }),
);
export type Reviews = z.output<typeof ReviewsSchema>;
type Verdict = z.output<typeof VerdictSchema>;

export interface Review {
  id: number;
  userId: bigint;
  state: 'approved' | 'changes_requested' | 'commented' | 'dismissed';
  submittedAt: Date;
}

const VERDICTS = {
  approved: 'APPROVED',
  changes_requested: 'CHANGES_REQUESTED',
  dismissed: 'DISMISSED',
} as const;

/** The later review; of one second, the one with the higher id. A dismissal is final. */
function laterVerdict(stored: Verdict | null, incoming: Verdict): Verdict {
  if (!stored) return incoming;
  if (stored.reviewId === incoming.reviewId) {
    return incoming.state === 'DISMISSED' ? incoming : stored;
  }
  const order =
    newestFirst(incoming.submittedAt, stored.submittedAt) || stored.reviewId - incoming.reviewId;
  return order < 0 ? incoming : stored;
}

/**
 * What stays at the limit: requests for changes, then the dismissed, whose own `submitted` can still
 * come. Approvals no longer count there.
 */
const verdictRank = (verdict: Verdict | null) =>
  ['CHANGES_REQUESTED', 'DISMISSED', 'APPROVED', undefined].indexOf(verdict?.state);

/**
 * The reviews with one more. A comment leaves the person's verdict as it is. A dismissed review
 * stays as such, so that its own `submitted`, if it comes later, does not bring it back.
 */
export function mergeReview(reviews: Reviews, review: Review): Reviews {
  const key = String(review.userId);
  const stored = reviews[key];
  const submittedAt = review.submittedAt.toISOString();
  const verdict =
    review.state === 'commented'
      ? (stored?.verdict ?? null)
      : laterVerdict(stored?.verdict ?? null, {
          state: VERDICTS[review.state],
          reviewId: review.id,
          submittedAt,
        });
  const lastSubmittedAt =
    stored && stored.lastSubmittedAt > submittedAt ? stored.lastSubmittedAt : submittedAt;
  const entries = Object.entries({ ...reviews, [key]: { verdict, lastSubmittedAt } });
  if (entries.length > MAX_REVIEWERS) {
    entries.sort(
      ([, a], [, b]) =>
        verdictRank(a.verdict) - verdictRank(b.verdict) ||
        newestFirst(a.lastSubmittedAt, b.lastSubmittedAt),
    );
  }
  return Object.fromEntries(entries.slice(0, MAX_REVIEWERS));
}

/** For display only: on a public repository the approval of a stranger counts too. */
export function reviewStateOf(reviews: Reviews): PrReviewState | null {
  const states = new Set(Object.values(reviews).map(({ verdict }) => verdict?.state));
  if (states.has('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
  const complete = Object.keys(reviews).length < MAX_REVIEWERS;
  return complete && states.has('APPROVED') ? 'APPROVED' : null;
}

/** A person asked for a review. */
export interface Reviewer {
  githubUserId: bigint;
  login: string;
}

export interface ReviewRequestsEvent {
  /** Everybody asked for a review as of the event. */
  listed: Reviewer[];
  /** Whose request this very event takes back. */
  unrequested: bigint | null;
  /** The event's `updated_at`. */
  at: Date;
  /** The record was last written from an event of the same second. */
  sameSecond: boolean;
  reviews: Reviews;
}

/** Whether somebody is in `next` who was not in `stored`; a new login of the same person is not. */
export function addsReviewer(stored: Reviewer[], next: Reviewer[]): boolean {
  const known = new Set(stored.map(({ githubUserId }) => githubUserId));
  return next.some(({ githubUserId }) => !known.has(githubUserId));
}

/**
 * Who is asked for a review after an applied `pull_request` event: its list, without those who have
 * reviewed since (GitHub ends a request with the review). In one second the review counts as the
 * later one: nobody asks again that fast.
 *
 * Of two events of one second neither list is known to be the newer. Asking several people at once
 * makes such events, each with a part of the names, so the lists are joined, and only a request
 * that the event itself takes back is dropped.
 */
export function nextReviewRequests(stored: Reviewer[], event: ReviewRequestsEvent): Reviewer[] {
  const { listed, unrequested, at, sameSecond, reviews } = event;
  const time = at.toISOString();
  // By id, so that nobody is there twice and the newest login wins.
  const byId = new Map(
    [...(sameSecond ? stored : []), ...listed].map((reviewer) => [reviewer.githubUserId, reviewer]),
  );
  return [...byId.values()]
    .filter(({ githubUserId }) => {
      const reviewedAt = reviews[String(githubUserId)]?.lastSubmittedAt;
      return githubUserId !== unrequested && (reviewedAt === undefined || reviewedAt < time);
    })
    .slice(0, MAX_REVIEW_REQUESTS);
}

/** `pull_requests.ci_suites`: commit → suite id → how it finished. */
export const CiSuitesSchema = z.record(
  z.string(),
  z.record(z.string(), z.object({ conclusion: z.string(), updatedAt: z.iso.datetime() })),
);
export type CiSuites = z.output<typeof CiSuitesSchema>;
type Suite = CiSuites[string][string];

export interface FinishedSuite {
  id: number;
  headSha: string;
  conclusion: string;
  updatedAt: Date;
}

/** The highest one among the suites of a commit decides its state. */
function severity({ conclusion }: Suite): number {
  switch (conclusion) {
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure':
      return 3;
    case 'success':
      return 1;
    case 'neutral':
    case 'skipped':
      return 0;
    // `cancelled`, `stale` and what GitHub may add: not a failure, since a cancelled run stays next
    // to the one that replaced it, and not a pass either.
    default:
      return 2;
  }
}

/**
 * The state of the checks of one commit. Only finished suites are known: the App receives
 * `check_suite.completed` alone, so this can be SUCCESS while another suite still runs.
 */
export function ciStateOf(suites: CiSuites, headSha: string): PrCiState | null {
  const found = Object.values(suites[headSha] ?? {}).map(severity);
  if (found.length === 0) return null;
  const worst = Math.max(...found);
  if (worst === 3) return 'FAILURE';
  return worst === 1 && found.length < MAX_SUITES ? 'SUCCESS' : 'NEUTRAL';
}

/** A re-run has the same id and a later time; of one second the worse result stays. */
function laterSuite(stored: Suite | undefined, incoming: Suite): Suite {
  if (!stored) return incoming;
  const order =
    newestFirst(incoming.updatedAt, stored.updatedAt) || severity(stored) - severity(incoming);
  return order < 0 ? incoming : stored;
}

/** Whether the commit is at the limit, so that a suite of it may have been cut. */
export const isFull = (suites: CiSuites, sha: string) =>
  Object.keys(suites[sha] ?? {}).length >= MAX_SUITES;

/**
 * The suites with more results, each kept under the commit it is for, also when that is not the
 * head (yet). Cut to the limits once, after the last result: a suite cut in between would come back
 * with an older result that follows.
 */
export function mergeSuites(suites: CiSuites, headSha: string, results: FinishedSuite[]): CiSuites {
  const merged = { ...suites };
  for (const { id, headSha: sha, conclusion, updatedAt } of results) {
    const incoming = { conclusion, updatedAt: updatedAt.toISOString() };
    merged[sha] = { ...merged[sha], [id]: laterSuite(merged[sha]?.[String(id)], incoming) };
  }
  const commits = Object.entries(merged).map(([sha, ofOne]): [string, CiSuites[string]] => {
    const kept = Object.entries(ofOne)
      // The worst stay at the limit.
      .sort(([, a], [, b]) => severity(b) - severity(a) || newestFirst(a.updatedAt, b.updatedAt))
      .slice(0, MAX_SUITES);
    return [sha, Object.fromEntries(kept)];
  });
  const newest = (ofOne: CiSuites[string]) =>
    Object.values(ofOne).reduce((max, { updatedAt }) => (updatedAt > max ? updatedAt : max), '');
  const others = commits
    .filter(([sha]) => sha !== headSha)
    .sort(([, a], [, b]) => newestFirst(newest(a), newest(b)))
    .slice(0, MAX_OTHER_COMMITS);
  return Object.fromEntries([...commits.filter(([sha]) => sha === headSha), ...others]);
}
