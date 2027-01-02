// The GitHub events about a pull request as the integration reads them: the used fields only.
// A `pull_request` event (UL-322) gives a snapshot, and nothing in that comes from the `action`:
// every event carries the whole pull request, so any of them alone gives the right record. A
// `pull_request_review` or `check_suite` event (UL-323) adds one fact to it.
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import type { PrState } from '../../../generated/prisma/client.js';
import { isRevertPullRequest } from '../../tasks/pr-task-links.js';
import type { FinishedSuite, Reviewer } from './pull-request-status.js';

/** A GitHub id as the payloads have it. */
export const githubId = z
  .int()
  .positive()
  .transform((value) => BigInt(value));

const id = githubId;

const time = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const PullRequestPayloadSchema = z.object({
  repository: z.object({ id, full_name: z.string().min(1).max(200), private: z.boolean() }),
  pull_request: z.object({
    id,
    number: z.int().positive(),
    title: z.string(),
    // Read for the task keys in it, then dropped: it can be private and is not in the snapshot.
    body: z.string().nullish(),
    html_url: z.string().startsWith('https://').max(500),
    state: z.enum(['open', 'closed']),
    draft: z.boolean().nullish(),
    merged: z.boolean().nullish(),
    created_at: time,
    merged_at: time.nullish(),
    updated_at: time,
    // Null for an account GitHub no longer has.
    user: z.object({ id, login: z.string().max(100), type: z.string() }).nullable(),
    // `repo` is null for a fork that was deleted.
    head: z.object({
      ref: z.string(),
      sha: z.string().max(64),
      repo: z.object({ id }).nullable(),
    }),
    base: z.object({ ref: z.string(), repo: z.object({ id }) }),
    // GitHub's schema allows a team in this list; it has no login and is left out.
    requested_reviewers: z.array(z.object({ id, login: z.string().max(100).optional() })),
    // Only whether there is one.
    requested_teams: z.array(z.unknown()).optional(),
  }),
  // Whom `review_requested` and `review_request_removed` are about; absent for a team.
  requested_reviewer: z.object({ id }).nullish(),
  /** Who did it. */
  sender: z.object({ id }).nullish(),
});

const ReviewPayloadSchema = z.object({
  repository: z.object({ id }),
  pull_request: z.object({ number: z.int().positive() }),
  review: z.object({
    id: z.int().positive(),
    // Null for an account GitHub no longer has.
    user: z.object({ id }).nullable(),
    state: z.enum(['approved', 'changes_requested', 'commented', 'dismissed']),
    // Null only while the review is not submitted.
    submitted_at: time.nullable(),
  }),
});

const CheckSuitePayloadSchema = z.object({
  repository: z.object({ id }),
  check_suite: z.object({
    id: z.int().positive(),
    head_sha: z.hex().min(1).max(64),
    conclusion: z.string().max(50).nullable(),
    updated_at: time,
    // Empty for a commit of a fork; can name pull requests of other repositories.
    pull_requests: z.array(
      z.object({ number: z.int().positive(), base: z.object({ repo: z.object({ id }) }) }),
    ),
  }),
});

export type PullRequestPayload = z.output<typeof PullRequestPayloadSchema>;
export type CheckSuitePayload = z.output<typeof CheckSuitePayloadSchema>;

/** What `pull_requests` keeps of a pull request, besides its number and GitHub id. */
export interface PullRequestSnapshot {
  title: string;
  url: string;
  authorLogin: string | null;
  authorGithubId: bigint | null;
  state: PrState;
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  isRevert: boolean;
  isFork: boolean;
  isBot: boolean;
  githubUpdatedAt: Date;
}

/**
 * The event, checked. A retry cannot mend a payload of another shape, so it fails the delivery at
 * once; the error names the fields and never their values, which can be a private repository's.
 */
export function parsePayload<T>(schema: z.ZodType<T>, event: string, payload: unknown): T {
  const result = schema.safeParse(payload);
  if (result.success) return result.data;
  const fields = new Set(result.error.issues.map(({ path }) => path.join('.')));
  throw new UnrecoverableError(`Not a ${event} payload: ${[...fields].join(', ')}`);
}

export const parsePullRequestPayload = (payload: unknown): PullRequestPayload =>
  parsePayload(PullRequestPayloadSchema, 'pull_request', payload);

export const parseReviewPayload = (payload: unknown) =>
  parsePayload(ReviewPayloadSchema, 'pull_request_review', payload);

export const parseCheckSuitePayload = (payload: unknown) =>
  parsePayload(CheckSuitePayloadSchema, 'check_suite', payload);

/**
 * A pull request as the REST API gives it (UL-334), read as an event of the repository `repoId`: the
 * API uses the names of the webhook. Undefined when it is of another shape or another repository.
 */
export function readRestPullRequest(
  { repoId, fullName, isPrivate }: { repoId: number; fullName: string; isPrivate: boolean },
  pullRequest: unknown,
): PullRequestPayload | undefined {
  const repository = { id: repoId, full_name: fullName, private: isPrivate };
  const { data } = PullRequestPayloadSchema.safeParse({ repository, pull_request: pullRequest });
  return data?.pull_request.base.repo.id === BigInt(repoId) ? data : undefined;
}

/** A stored `check_suite` payload read again; undefined when it is of another shape. */
export const readCheckSuitePayload = (payload: unknown): CheckSuitePayload | undefined =>
  CheckSuitePayloadSchema.safeParse(payload).data;

/** The result of the suite; null when GitHub gives none, so that there is nothing to keep. */
export function finishedSuiteOf({ check_suite: suite }: CheckSuitePayload): FinishedSuite | null {
  const { id, head_sha: headSha, conclusion, updated_at: updatedAt } = suite;
  return conclusion === null ? null : { id, headSha, conclusion, updatedAt };
}

/** The people asked for a review; the teams are left out. */
export function requestedReviewersOf({ pull_request: pr }: PullRequestPayload): Reviewer[] {
  return pr.requested_reviewers.flatMap(({ id: githubUserId, login }) =>
    login === undefined ? [] : [{ githubUserId, login }],
  );
}

/** Whether a person or a team is asked for a review. */
export const reviewPendingOf = ({ pull_request: pr }: PullRequestPayload): boolean =>
  pr.requested_reviewers.length > 0 || (pr.requested_teams?.length ?? 0) > 0;

export function snapshotOf({ pull_request: pr }: PullRequestPayload): PullRequestSnapshot {
  return {
    title: pr.title.slice(0, 1000),
    url: pr.html_url,
    authorLogin: pr.user?.login ?? null,
    authorGithubId: pr.user?.id ?? null,
    state: pr.merged ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN',
    draft: pr.draft ?? false,
    headRef: pr.head.ref.slice(0, 255),
    headSha: pr.head.sha,
    baseRef: pr.base.ref.slice(0, 255),
    isRevert: isRevertPullRequest({ title: pr.title, branch: pr.head.ref }),
    isFork: pr.head.repo?.id !== pr.base.repo.id,
    isBot: pr.user?.type === 'Bot',
    githubUpdatedAt: pr.updated_at,
  };
}

/**
 * `pull_requests.moves_at` of a record that a person's paste made (UL-334): no event of it has been
 * seen yet. Not null, which a record from before UL-326 has.
 */
export const NO_EVENT_SEEN = new Date(0);

/**
 * What the record becomes after an event, or null when the event is older than the record. GitHub
 * promises no order and `updated_at` has whole seconds, so events of one second are told apart by
 * what cannot have happened: nothing precedes `opened`, a merge is final, and only `reopened`
 * opens a closed pull request. Two other events of one second cannot be ordered: the later arrival
 * wins, and the next event corrects it.
 *
 * `appliedBefore`: an earlier attempt of this delivery wrote it already. What the record holds of
 * the same second is then this event or a later arrival; an older record was made anew after a
 * reconnect and still lacks it.
 */
export function nextSnapshot(
  stored: PullRequestSnapshot,
  incoming: PullRequestSnapshot,
  action: string | null,
  appliedBefore = false,
): PullRequestSnapshot | null {
  const age = incoming.githubUpdatedAt.getTime() - stored.githubUpdatedAt.getTime();
  if (age < 0) return null;
  if (age === 0) {
    if (appliedBefore || action === 'opened') return null;
    if (stored.state === 'MERGED' && incoming.state !== 'MERGED') return null;
    if (stored.state === 'CLOSED' && incoming.state === 'OPEN' && action !== 'reopened') {
      return null;
    }
  }
  return stored.state === 'MERGED' ? { ...incoming, state: 'MERGED' } : incoming;
}

/**
 * The record before an event and after it, or null when the event changes nothing. `prev` is null on
 * first sight.
 *
 * A record made by hand is not the state before its first event: it can hold the very change the
 * event is about, whose move would then be lost. So that event counts as first sight, also when it is
 * older than GitHub's answer to the paste: the events after it are on their way. Three exceptions:
 * - The end of one that was stored open. Since the paste it has counted as open work on its tasks and
 *   may have held them back, so its end is judged as that of any pull request known to be open.
 * - Another event than `closed` that shows a merge. Only `closed` says what the pull request named by
 *   then: a key this one adds may be from after the merge, and when that is not certain, the task stays.
 * - An event older than both the record and the connection. Later ones may have been ignored before
 *   the connection, so this one must not turn the record back.
 */
export function placeEvent(
  stored: PullRequestSnapshot,
  incoming: PullRequestSnapshot,
  event: {
    action: string | null;
    movesAt: Date | null;
    connectedAt: Date;
    /** See `nextSnapshot`. */
    appliedBefore: boolean;
  },
): { prev: PullRequestSnapshot | null; next: PullRequestSnapshot } | null {
  if (event.movesAt?.getTime() !== NO_EVENT_SEEN.getTime()) {
    const next = nextSnapshot(stored, incoming, event.action, event.appliedBefore);
    return next && { prev: stored, next };
  }
  const at = incoming.githubUpdatedAt;
  if (at < stored.githubUpdatedAt && at < event.connectedAt) return null;
  const isEnd = stored.state === 'OPEN' && incoming.state !== 'OPEN';
  const isAfterMerge = incoming.state === 'MERGED' && event.action !== 'closed';
  return { prev: isEnd || isAfterMerge ? stored : null, next: incoming };
}
