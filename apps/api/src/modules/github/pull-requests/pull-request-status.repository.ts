import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type EventSource, lockConnection, markApplied } from './event-transaction.repository.js';
import {
  CiSuitesSchema,
  ciStateOf,
  addsReviewer,
  type FinishedSuite,
  mergeReview,
  isFull,
  mergeSuites,
  nextReviewRequests,
  type Review,
  type ReviewRequestsEvent,
  ReviewsSchema,
  reviewStateOf,
} from './pull-request-status.js';
import { MAX_STORED_RESULTS, type StoredResult, storedSuites } from './stored-results.js';

/** One commit can be the head of many pull requests; so many of them take a result at most. */
export const MAX_PULL_REQUESTS_PER_SUITE = 100;

/** The pull requests the event is about; empty when none has a record. */
export interface AppliedStatusEvent {
  projectRepoId: string;
  projectId: string;
  pullRequestIds: string[];
  /**
   * Those of them that may look different now (UL-333): their common result, verdict or requests
   * changed. In a retry all of them, since what the first attempt changed is not known any more.
   */
  changedIds: string[];
  /** When the delivery reached us, if an earlier attempt of it has been here; else null. */
  retryOf: Date | null;
  /** The delivery reached us before the repository was connected (again). */
  beforeConnection: boolean;
}

/**
 * Writes who is asked for a review after an applied `pull_request` event. Call it inside the
 * transaction that wrote the pull request, while holding its row. True when somebody is asked who
 * was not before (UL-204).
 */
export async function syncReviewRequests(
  tx: Prisma.TransactionClient,
  pullRequestId: string,
  { firstSight, ...event }: ReviewRequestsEvent & { firstSight: boolean },
): Promise<boolean> {
  const stored = await tx.pullRequestReviewRequest.findMany({
    where: { pullRequestId },
    select: { githubUserId: true, login: true },
  });
  const wanted = nextReviewRequests(stored, event);
  const unchanged = stored.filter((old) =>
    wanted.some((now) => now.githubUserId === old.githubUserId && now.login === old.login),
  );
  // On first sight every name is new, also one that a person's paste has stored (UL-334).
  const added = addsReviewer(firstSight ? [] : stored, wanted);
  if (unchanged.length === stored.length && stored.length === wanted.length) return added;
  await tx.pullRequestReviewRequest.deleteMany({ where: { pullRequestId } });
  await tx.pullRequestReviewRequest.createMany({
    data: wanted.map((reviewer) => ({ ...reviewer, pullRequestId })),
  });
  return added;
}

/**
 * The stored `check_suite` deliveries of one commit, newest first (UL-1033), whatever their status:
 * a result without a record is `DONE`, one from before the connection `IGNORED`. By the commit
 * alone, since the suite of a fork names no pull request. The conditions on the event, the action
 * and the commit are those of `github_deliveries_check_suite_commit_idx`, letter for letter.
 */
export const storedResultsQuery = (
  { repoId, installationId }: Pick<EventSource, 'repoId' | 'installationId'>,
  sha: string,
) => Prisma.sql`
  SELECT received_at AS "receivedAt",
    jsonb_build_object(
      'repository', jsonb_build_object('id', payload #> '{repository,id}'),
      'check_suite', payload -> 'check_suite'
    ) AS payload
  FROM github_deliveries
  WHERE event = 'check_suite' AND action = 'completed'
    AND payload #>> '{check_suite,head_sha}' = ${sha}
    AND payload #>> '{repository,id}' = ${String(repoId)}
    AND installation_id = ${installationId}
  ORDER BY received_at DESC
  LIMIT ${MAX_STORED_RESULTS}`;

/**
 * Every stored result of one commit. Call it while holding the `project_repos` row: a delivery
 * stored too late to be read here finds the record afterwards.
 */
export async function readStoredSuites(
  tx: Prisma.TransactionClient,
  source: Pick<EventSource, 'repoId' | 'installationId'>,
  sha: string,
): Promise<FinishedSuite[]> {
  return storedSuites(sha, await tx.$queryRaw<StoredResult[]>(storedResultsQuery(source, sha)));
}

/**
 * The verdicts and checks of a pull request (UL-323). Locks as `PullRequestsRepository.applyEvent`:
 * the `project_repos` row, then the pull requests by id. Neither event can make a record: it does
 * not carry the whole pull request, whose own next event does.
 *
 * The mark of the delivery decides nothing here (only which events are sent again). The rules in `pull-request-status.ts` do not depend
 * on the order, so a retry after the commit writes the same again; and a record that was made, or
 * whose head came to the commit, between the attempts gets a fact it would otherwise never have.
 */
@Injectable()
export class PullRequestStatusRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Null when no project is connected to the repository through that installation. */
  applyReview(
    event: EventSource & { number: number; review: Review },
  ): Promise<AppliedStatusEvent | null> {
    const { number, review } = event;
    return this.apply(event, async (tx, projectRepoId) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM pull_requests
        WHERE project_repo_id = ${projectRepoId}::uuid AND number = ${number}
        FOR UPDATE`;
      if (!locked) return { ids: [], changedIds: [] };
      const where = { id: locked.id };
      const stored = await tx.pullRequest.findUniqueOrThrow({
        where,
        select: { reviews: true, reviewState: true, githubUpdatedAt: true },
      });
      const reviews = mergeReview(ReviewsSchema.parse(stored.reviews), review);
      const reviewState = reviewStateOf(reviews);
      await tx.pullRequest.update({
        where,
        data: { reviews, reviewState },
        select: { id: true },
      });
      let changed = reviewState !== stored.reviewState;
      // A newer list than the review has the last word: the person can be asked again in it.
      if (review.submittedAt >= stored.githubUpdatedAt) {
        const { count } = await tx.pullRequestReviewRequest.deleteMany({
          where: { pullRequestId: locked.id, githubUserId: review.userId },
        });
        changed ||= count > 0;
      }
      return { ids: [locked.id], changedIds: changed ? [locked.id] : [] };
    });
  }

  /** Null when no project is connected to the repository through that installation. */
  applyCheckSuite(
    event: EventSource & { numbers: number[]; suite: FinishedSuite },
  ): Promise<AppliedStatusEvent | null> {
    const { numbers, suite } = event;
    return this.apply(event, async (tx, projectRepoId) => {
      // By the commit too: the event names no pull request when the commit is a fork's.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM pull_requests
        WHERE project_repo_id = ${projectRepoId}::uuid
          AND (number = ANY(${numbers}::int[]) OR (head_sha = ${suite.headSha} AND state = 'OPEN'))
        ORDER BY id
        LIMIT ${MAX_PULL_REQUESTS_PER_SUITE}
        FOR UPDATE`;
      const ids = locked.map(({ id }) => id);
      const rows = await tx.pullRequest.findMany({
        where: { id: { in: ids } },
        select: { id: true, headSha: true, ciSuites: true, ciState: true },
      });
      const known = rows.map((row) => ({ ...row, ciSuites: CiSuitesSchema.parse(row.ciSuites) }));
      // At the limit this suite may have been cut with a later result, which only its delivery has.
      const results = known.some(({ ciSuites }) => isFull(ciSuites, suite.headSha))
        ? [...(await readStoredSuites(tx, event, suite.headSha)), suite]
        : [suite];
      const changedIds: string[] = [];
      for (const { id, headSha, ciSuites: stored, ciState: before } of known) {
        const ciSuites = mergeSuites(stored, headSha, results);
        const ciState = ciStateOf(ciSuites, headSha);
        await tx.pullRequest.update({
          where: { id },
          data: { ciSuites, ciState },
          select: { id: true },
        });
        if (ciState !== before) changedIds.push(id);
      }
      return { ids, changedIds };
    });
  }

  private apply(
    event: EventSource,
    write: (
      tx: Prisma.TransactionClient,
      projectRepoId: string,
    ) => Promise<{ ids: string[]; changedIds: string[] }>,
  ): Promise<AppliedStatusEvent | null> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const repo = await lockConnection(tx, event);
        if (!repo) return null;
        const { ids: pullRequestIds, changedIds } = await write(tx, repo.id);
        const result = { projectRepoId: repo.id, projectId: repo.projectId, pullRequestIds };
        // Without a record nothing was applied: such a delivery can be told by its missing mark.
        if (pullRequestIds.length === 0) {
          return { ...result, changedIds, retryOf: null, beforeConnection: false };
        }
        const { marked, receivedAt } = await markApplied(tx, event.deliveryId);
        return {
          ...result,
          changedIds: marked ? pullRequestIds : changedIds,
          retryOf: marked ? receivedAt : null,
          beforeConnection: receivedAt < repo.createdAt,
        };
      }),
    );
  }
}
