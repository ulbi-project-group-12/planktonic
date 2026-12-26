import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { type EventSource, lockConnection, markApplied } from './event-transaction.repository.js';
import {
  CiSuitesSchema,
  ciStateOf,
  type FinishedSuite,
  mergeReview,
  mergeSuite,
  nextReviewRequests,
  type Review,
  type ReviewRequestsEvent,
  ReviewsSchema,
  reviewStateOf,
} from './pull-request-status.js';

/** One commit can be the head of many pull requests; so many of them take a result at most. */
export const MAX_PULL_REQUESTS_PER_SUITE = 100;

/** The pull requests the event is about; empty when none has a record. */
export interface AppliedStatusEvent {
  projectId: string;
  pullRequestIds: string[];
}

/**
 * Writes who is asked for a review after an applied `pull_request` event. Call it inside the
 * transaction that wrote the pull request, while holding its row.
 */
export async function syncReviewRequests(
  tx: Prisma.TransactionClient,
  pullRequestId: string,
  event: ReviewRequestsEvent,
): Promise<void> {
  const stored = await tx.pullRequestReviewRequest.findMany({
    where: { pullRequestId },
    select: { githubUserId: true, login: true },
  });
  const wanted = nextReviewRequests(stored, event);
  const unchanged = stored.filter((old) =>
    wanted.some((now) => now.githubUserId === old.githubUserId && now.login === old.login),
  );
  if (unchanged.length === stored.length && stored.length === wanted.length) return;
  await tx.pullRequestReviewRequest.deleteMany({ where: { pullRequestId } });
  await tx.pullRequestReviewRequest.createMany({
    data: wanted.map((reviewer) => ({ ...reviewer, pullRequestId })),
  });
}

/**
 * The verdicts and checks of a pull request (UL-323). Locks as `PullRequestsRepository.applyEvent`:
 * the `project_repos` row, then the pull requests by id. Neither event can make a record: it does
 * not carry the whole pull request, whose own next event does.
 *
 * The mark of the delivery is set and not read. The rules in `pull-request-status.ts` do not depend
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
      if (!locked) return [];
      const where = { id: locked.id };
      const stored = await tx.pullRequest.findUniqueOrThrow({
        where,
        select: { reviews: true, githubUpdatedAt: true },
      });
      const reviews = mergeReview(ReviewsSchema.parse(stored.reviews), review);
      await tx.pullRequest.update({
        where,
        data: { reviews, reviewState: reviewStateOf(reviews) },
        select: { id: true },
      });
      // A newer list than the review has the last word: the person can be asked again in it.
      if (review.submittedAt >= stored.githubUpdatedAt) {
        await tx.pullRequestReviewRequest.deleteMany({
          where: { pullRequestId: locked.id, githubUserId: review.userId },
        });
      }
      return [locked.id];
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
        select: { id: true, headSha: true, ciSuites: true },
      });
      for (const { id, headSha, ciSuites: stored } of rows) {
        const ciSuites = mergeSuite(CiSuitesSchema.parse(stored), headSha, suite);
        await tx.pullRequest.update({
          where: { id },
          data: { ciSuites, ciState: ciStateOf(ciSuites, headSha) },
          select: { id: true },
        });
      }
      return ids;
    });
  }

  private apply(
    event: EventSource,
    write: (tx: Prisma.TransactionClient, projectRepoId: string) => Promise<string[]>,
  ): Promise<AppliedStatusEvent | null> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const repo = await lockConnection(tx, event);
        if (!repo) return null;
        const pullRequestIds = await write(tx, repo.id);
        // Without a record nothing was applied: such a delivery can be told by its missing mark.
        if (pullRequestIds.length > 0) await markApplied(tx, event.deliveryId);
        return { projectId: repo.projectId, pullRequestIds };
      }),
    );
  }
}
