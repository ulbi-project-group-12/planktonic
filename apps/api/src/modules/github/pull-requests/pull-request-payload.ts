// A `pull_request` event as the integration reads it (UL-322): the used fields only, and the
// snapshot they make. Nothing here comes from the event's `action`: every event carries the whole
// pull request, so any of them alone gives the right record.
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import type { PrState } from '../../../generated/prisma/client.js';
import { isRevertPullRequest } from '../../tasks/pr-task-links.js';

const id = z
  .int()
  .positive()
  .transform((value) => BigInt(value));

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
    updated_at: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
    // Null for an account GitHub no longer has.
    user: z.object({ id, login: z.string().max(100), type: z.string() }).nullable(),
    // `repo` is null for a fork that was deleted.
    head: z.object({
      ref: z.string(),
      sha: z.string().max(64),
      repo: z.object({ id }).nullable(),
    }),
    base: z.object({ ref: z.string(), repo: z.object({ id }) }),
  }),
});

export type PullRequestPayload = z.output<typeof PullRequestPayloadSchema>;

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
export function parsePullRequestPayload(payload: unknown): PullRequestPayload {
  const result = PullRequestPayloadSchema.safeParse(payload);
  if (result.success) return result.data;
  const fields = new Set(result.error.issues.map(({ path }) => path.join('.')));
  throw new UnrecoverableError(`Not a pull_request payload: ${[...fields].join(', ')}`);
}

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
