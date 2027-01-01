import { RepoRulesSchema } from '@app/contracts';
import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { OutboxService } from '../../../core/outbox/outbox.service.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { CommittedNotification } from '../../notifications/notification-events.service.js';
import { type AutomaticMoveResult, moveTasks } from './automatic-moves.repository.js';
import { lockConnection, markApplied } from './event-transaction.repository.js';
import { placeEvent, type PullRequestSnapshot } from './pull-request-payload.js';
import type { TaskLinkChanges } from './pull-request-links.js';
import { syncTaskLinks } from './pull-request-links.repository.js';
import { automaticMoves } from './pull-request-rules.js';
import {
  CiSuitesSchema,
  ciStateOf,
  mergeSuites,
  type Reviewer,
  ReviewsSchema,
} from './pull-request-status.js';
import { readStoredSuites, syncReviewRequests } from './pull-request-status.repository.js';
import {
  type ReviewRequest,
  ReviewRequestNotificationsRepository,
} from './review-request-notifications.repository.js';

export interface PullRequestEvent {
  deliveryId: string;
  /** Both must match one `project_repos` row: that is what makes the event ours. */
  repoId: bigint;
  installationId: bigint;
  /** What GitHub calls the repository at the time of the event. */
  repository: { fullName: string; isPrivate: boolean };
  number: number;
  githubId: bigint;
  action: string | null;
  snapshot: PullRequestSnapshot;
  /** When the pull request was created on GitHub. */
  createdAt: Date;
  /** When it was merged there; null when it was not. */
  mergedAt: Date | null;
  /** The description: read for task keys, never stored. */
  body: string | null;
  /** Everybody asked for a review as of this event. */
  requestedReviewers: Reviewer[];
  /** A person or a team is asked for a review. */
  reviewPending: boolean;
  /** Whose request this very event takes back. */
  unrequested: bigint | null;
  /** The person this very event asks; null for a team and for any other event. */
  reviewRequest: ReviewRequest | null;
}

export interface AppliedPullRequestEvent {
  /** False when the record stays as it was: the event is older, or an earlier attempt wrote it. */
  applied: boolean;
  projectRepoId: string;
  projectId: string;
  pullRequestId: string;
  /** The record before this event; null when this event is the first one seen. */
  prev: PullRequestSnapshot | null;
  /** The record now. */
  next: PullRequestSnapshot;
  /** What became of its links to tasks; null when the event was not applied. */
  links: TaskLinkChanges | null;
  /** What it did to the tasks (UL-326, UL-327, UL-328); null when it asked for no move. */
  moves: AutomaticMoveResult | null;
  /** When the delivery reached us, if an earlier attempt of it has been here; else null. */
  retryOf: Date | null;
  /** The delivery reached us before the repository was connected (again). */
  beforeConnection: boolean;
  /** The notification of a review request this attempt wrote, to announce (UL-346). */
  notified: CommittedNotification | null;
}

const SNAPSHOT = {
  title: true,
  url: true,
  authorLogin: true,
  authorGithubId: true,
  state: true,
  draft: true,
  headRef: true,
  headSha: true,
  baseRef: true,
  isRevert: true,
  isFork: true,
  isBot: true,
  githubUpdatedAt: true,
} as const;

const joinResults = (results: AutomaticMoveResult[]): AutomaticMoveResult => ({
  moved: results.flatMap(({ moved }) => moved),
  noColumn: results.some(({ noColumn }) => noColumn),
});

/** `pull_requests`: one record per pull request of a connected repository (UL-322). */
@Injectable()
export class PullRequestsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly reviewRequests: ReviewRequestNotificationsRepository,
  ) {}

  /**
   * Brings the record up to date with one event, in one transaction. Null when no project is
   * connected to the repository through that installation. The delivery is marked in the same
   * transaction, so a retry does not write its event over a newer one of the same second.
   *
   * Lock order (README "GitHub App for development"): the `project_repos` row, so that a
   * disconnect waits for the event or the event finds the row gone; then the pull request's row and
   * its review requests; then the tasks it is or becomes linked to, by id; then the links
   * (`syncTaskLinks`) and the columns its tasks move to (`moveTasks`). A close can lock two of them,
   * In progress and Done; nothing else that writes tasks does, and the events of one project go one
   * after another, so no two transactions wait for each other's column. Last the notification of a
   * review request (UL-346), which takes only the key locks of the two people and the workspace.
   * Not a shared lock: the repository's name is written in here too, and two events that share the
   * lock would each wait for the other. So the events of one repository go one after another.
   */
  applyEvent(event: PullRequestEvent): Promise<AppliedPullRequestEvent | null> {
    const { number, snapshot } = event;
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const repo = await lockConnection(tx, event);
        if (!repo) return null;
        const projectRepoId = repo.id;
        const where = { projectRepoId_number: { projectRepoId, number } };

        // Nothing when the record exists: `count` tells the two apart.
        const { count } = await tx.pullRequest.createMany({
          data: [
            {
              projectRepoId,
              number,
              githubId: event.githubId,
              ...snapshot,
              movesAt: snapshot.githubUpdatedAt,
            },
          ],
          skipDuplicates: true,
        });
        await tx.$queryRaw`
          SELECT id FROM pull_requests
          WHERE project_repo_id = ${projectRepoId}::uuid AND number = ${number}
          FOR UPDATE`;
        const {
          id: pullRequestId,
          ciSuites: knownSuites,
          reviews,
          movesAt,
          ...stored
        } = await tx.pullRequest.findUniqueOrThrow({
          where,
          select: { id: true, ciSuites: true, reviews: true, movesAt: true, ...SNAPSHOT },
        });
        // Read under the lock of the record: another attempt of this delivery has ended or waits.
        const { marked, receivedAt } = await markApplied(tx, event.deliveryId);
        // An older event carries an older name, and a retry has written its own already.
        const at = snapshot.githubUpdatedAt;
        if (!marked) {
          await tx.projectRepo.updateMany({
            where: { id: projectRepoId, githubUpdatedAt: { lte: at } },
            data: { ...event.repository, githubUpdatedAt: at },
          });
        }
        const retryOf = marked ? receivedAt : null;
        const beforeConnection = receivedAt < repo.createdAt;
        const ids = { projectRepoId, projectId: repo.projectId, pullRequestId };
        const result = { ...ids, retryOf, beforeConnection };
        const placed =
          count === 1
            ? { prev: null, next: stored }
            : placeEvent(stored, snapshot, {
                action: event.action,
                movesAt,
                connectedAt: repo.createdAt,
                appliedBefore: marked,
              });
        const notify = async () =>
          event.reviewRequest &&
          this.reviewRequests.notify(tx, event.reviewRequest, {
            event,
            connection: repo,
            pullRequestId,
            headSha: snapshot.headSha,
            at,
            beforeConnection,
          });
        if (!placed) {
          const kept = { prev: stored, next: stored };
          const notified = await notify();
          return { ...result, applied: false, ...kept, links: null, moves: null, notified };
        }
        const { prev, next } = placed;
        // The checks of the commit it has now; they can have finished before this event came, or
        // before the record. With every applied event, so that one makes up for an older worker.
        const ciSuites = mergeSuites(
          CiSuitesSchema.parse(knownSuites),
          next.headSha,
          await readStoredSuites(tx, event, next.headSha),
        );
        await tx.pullRequest.update({
          where,
          data: {
            ...next,
            ciSuites,
            ciState: ciStateOf(ciSuites, next.headSha),
            movesAt: next.githubUpdatedAt,
          },
          select: { id: true },
        });
        const reviewerAdded = await syncReviewRequests(tx, pullRequestId, {
          firstSight: prev === null,
          listed: event.requestedReviewers,
          unrequested: event.unrequested,
          at: next.githubUpdatedAt,
          sameSecond: prev?.githubUpdatedAt.getTime() === next.githubUpdatedAt.getTime(),
          reviews: ReviewsSchema.parse(reviews),
        });
        // With every event that is applied, whatever its action: each carries the whole text, and
        // an `edited` that a later push has overtaken is never applied itself.
        const links = await syncTaskLinks(tx, {
          projectId: repo.projectId,
          pullRequestId,
          text: { ...next, branch: next.headRef, body: event.body },
          firstSight: prev === null,
        });
        // A retry whose record was made anew after a reconnect: its move was decided the first time.
        const wanted = marked
          ? []
          : automaticMoves(
              {
                action: event.action,
                receivedAt,
                prev,
                next,
                links,
                reviewerAdded,
                reviewPending: event.reviewPending,
                linksCurrent: movesAt?.getTime() === prev?.githubUpdatedAt.getTime(),
                createdAt: event.createdAt,
                mergedAt: event.mergedAt,
                connectedAt: repo.createdAt,
              },
              RepoRulesSchema.parse(repo.rules),
            );
        const source = { projectId: repo.projectId, pullRequestId, deliveryId: event.deliveryId };
        const results: AutomaticMoveResult[] = [];
        for (const move of wanted) results.push(await moveTasks(tx, this.outbox, source, move));
        const moves = results.length === 0 ? null : joinResults(results);
        return { ...result, applied: true, prev, next, links, moves, notified: await notify() };
      }),
    );
  }
}
