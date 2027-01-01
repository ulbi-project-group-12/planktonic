import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { GithubDeliveryStatus, type Prisma } from '../../../generated/prisma/client.js';
import { GITHUB_PROVIDER } from '../../auth/github/github.repository.js';
import type { CommittedNotification } from '../../notifications/notification-events.service.js';
import { NotificationService } from '../../notifications/notification.service.js';
import type { Connection, EventSource } from './event-transaction.repository.js';

/** Who asked whom for a review in this very event, by GitHub's numeric ids. */
export interface ReviewRequest {
  reviewerId: bigint;
  /** Null when GitHub names nobody. */
  senderId: bigint | null;
}

/** How much earlier than GitHub's time of a review our clock may say that its delivery came. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** The notification of a person asked for a review on GitHub (UL-346, docs/notifications.md). */
@Injectable()
export class ReviewRequestNotificationsRepository {
  constructor(
    private readonly access: AccessService,
    private readonly notifications: NotificationService,
  ) {}

  /**
   * Notifies the member linked to the asked account, inside the transaction of the event and as its
   * last step. That holds the `project_repos` row and the pull request, so the requests read here are
   * those after this event; the insert adds only the key locks of its foreign keys. Returns what to
   * announce after the commit, null when nothing was written.
   *
   * Called also for an event older than the record and by every attempt: a push that overtakes the
   * request does not swallow it, and the dedupe key absorbs the rest. Nobody is told of a request that
   * is not open any more, of one from before the connection, or of a repository they do not see. That
   * right is asked again at every read, so the row keeps ids only.
   */
  async notify(
    tx: Prisma.TransactionClient,
    { reviewerId, senderId }: ReviewRequest,
    source: {
      event: Pick<EventSource, 'repoId' | 'installationId'>;
      connection: Connection;
      pullRequestId: string;
      /** The head the request was made on: that of the event, not of the record. */
      headSha: string;
      /** GitHub's time of the event. */
      at: Date;
      beforeConnection: boolean;
    },
  ): Promise<CommittedNotification | null> {
    const { event, connection, pullRequestId, headSha, at, beforeConnection } = source;
    if (beforeConnection || at < connection.createdAt) return null;
    const asked = await tx.pullRequestReviewRequest.findUnique({
      where: { pullRequestId_githubUserId: { pullRequestId, githubUserId: reviewerId } },
      select: { pullRequest: { select: { number: true, githubUpdatedAt: true } } },
    });
    if (!asked) return null;

    const reviewer = await findLinkedUser(tx, reviewerId);
    if (reviewer === null) return null;
    const { installation, project } = await tx.projectRepo.findUniqueOrThrow({
      where: { id: connection.id },
      select: {
        installation: { select: { suspendedAt: true } },
        project: { select: { workspaceId: true } },
      },
    });
    if (installation.suspendedAt !== null) return null;
    if (!(await this.access.canSeeRepo({ id: reviewer }, connection.id, tx))) return null;
    if (await hasStoredReview(tx, event, reviewerId, asked.pullRequest)) return null;

    const { workspaceId } = project;
    const dedupeKey = `review:${pullRequestId}:${headSha}`;
    const outcome = await this.notifications.notify(
      {
        userId: reviewer,
        actorId: senderId === null ? null : await findLinkedUser(tx, senderId, workspaceId),
        workspaceId,
        type: 'review_requested',
        entityType: 'PULL_REQUEST',
        entityId: pullRequestId,
        payload: {},
        dedupeKey,
      },
      undefined,
      tx,
    );
    return outcome === 'created' ? { userId: reviewer, dedupeKey } : null;
  }
}

/**
 * Whether a stored delivery has a review that answers the request. A review that comes before the
 * pull request has a record is kept nowhere else, so the list of the record still names the person.
 * The rule is that of `PullRequestStatusRepository.applyReview`: a record newer than the review has
 * the last word, since the person can be asked again in it.
 *
 * Every status is named and the time bounded, for the index on both: a review cannot come before it
 * was given.
 */
async function hasStoredReview(
  tx: Prisma.TransactionClient,
  { repoId, installationId }: Pick<EventSource, 'repoId' | 'installationId'>,
  reviewerId: bigint,
  { number, githubUpdatedAt }: { number: number; githubUpdatedAt: Date },
): Promise<boolean> {
  const since = new Date(githubUpdatedAt.getTime() - CLOCK_SKEW_MS);
  const reviews = await tx.$queryRaw<{ submittedAt: string | null }[]>`
    SELECT payload #>> '{review,submitted_at}' AS "submittedAt"
    FROM github_deliveries
    WHERE status = ANY(${Object.values(GithubDeliveryStatus)}::github_delivery_status[])
      AND received_at >= ${since}
      AND event = 'pull_request_review' AND installation_id = ${installationId}
      AND payload #>> '{repository,id}' = ${String(repoId)}
      AND payload #>> '{pull_request,number}' = ${String(number)}
      AND payload #>> '{review,user,id}' = ${String(reviewerId)}`;
  return reviews.some(
    ({ submittedAt }) => submittedAt !== null && new Date(submittedAt) >= githubUpdatedAt,
  );
}

/**
 * Whose account it is. With `workspaceId` a member of that workspace only: an account here of
 * somebody outside it is not named to its people.
 */
async function findLinkedUser(
  tx: Prisma.TransactionClient,
  githubUserId: bigint,
  workspaceId?: string,
): Promise<string | null> {
  const account = await tx.externalAccount.findFirst({
    where: {
      provider: GITHUB_PROVIDER,
      providerAccountId: String(githubUserId),
      ...(workspaceId !== undefined && {
        user: { workspaceMemberships: { some: { workspaceId } } },
      }),
    },
    select: { userId: true },
  });
  return account?.userId ?? null;
}
