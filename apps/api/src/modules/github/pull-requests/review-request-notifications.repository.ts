import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { GITHUB_PROVIDER } from '../../auth/github/github.repository.js';
import type { CommittedNotification } from '../../notifications/notification-events.service.js';
import { NotificationService } from '../../notifications/notification.service.js';
import type { Connection } from './event-transaction.repository.js';

/** Who asked whom for a review in this very event, by GitHub's numeric ids. */
export interface ReviewRequest {
  reviewerId: bigint;
  /** Null when GitHub names nobody. */
  senderId: bigint | null;
}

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
      connection: Connection;
      pullRequestId: string;
      /** The head the request was made on: that of the event, not of the record. */
      headSha: string;
      /** GitHub's time of the event. */
      at: Date;
      beforeConnection: boolean;
    },
  ): Promise<CommittedNotification | null> {
    const { connection, pullRequestId, headSha, at, beforeConnection } = source;
    if (beforeConnection || at < connection.createdAt) return null;
    const asked = await tx.pullRequestReviewRequest.findUnique({
      where: { pullRequestId_githubUserId: { pullRequestId, githubUserId: reviewerId } },
      select: { pullRequestId: true },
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
