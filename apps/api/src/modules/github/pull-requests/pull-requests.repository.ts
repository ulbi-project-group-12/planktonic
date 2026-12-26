import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { nextSnapshot, type PullRequestSnapshot } from './pull-request-payload.js';
import type { TaskLinkChanges } from './pull-request-links.js';
import { syncTaskLinks } from './pull-request-links.repository.js';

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
  /** The description: read for task keys, never stored. */
  body: string | null;
}

export interface AppliedPullRequestEvent {
  /** False when the record stays as it was: the event is older, or an earlier attempt wrote it. */
  applied: boolean;
  projectRepoId: string;
  projectId: string;
  pullRequestId: string;
  /** The record before this event; null when this event created it. */
  prev: PullRequestSnapshot | null;
  /** The record now. */
  next: PullRequestSnapshot;
  /** What became of its links to tasks; null when the event was not applied. */
  links: TaskLinkChanges | null;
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

/** The connection the event belongs to, locked until the transaction ends. */
async function lockConnection(tx: Prisma.TransactionClient, event: PullRequestEvent) {
  const [repo] = await tx.$queryRaw<{ id: string; projectId: string }[]>`
    SELECT id, project_id AS "projectId" FROM project_repos
    WHERE repo_id = ${event.repoId} AND installation_id = ${event.installationId}
    FOR NO KEY UPDATE`;
  return repo;
}

/** `pull_requests`: one record per pull request of a connected repository (UL-322). */
@Injectable()
export class PullRequestsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Brings the record up to date with one event, in one transaction. Null when no project is
   * connected to the repository through that installation. The delivery is marked in the same
   * transaction, so a retry does not write its event over a newer one of the same second.
   *
   * Lock order (README "GitHub App for development"): the `project_repos` row, so that a
   * disconnect waits for the event or the event finds the row gone; then the pull request's row;
   * then the tasks it is or becomes linked to, by id; the links last (`syncTaskLinks`).
   * Not a shared lock: the repository's name is written in here too, and two events that share the
   * lock would each wait for the other. So the events of one repository go one after another.
   */
  applyEvent(event: PullRequestEvent): Promise<AppliedPullRequestEvent | null> {
    const { number, snapshot } = event;
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        // Twice: the first may have waited for a disconnect, and only a new statement sees a
        // connection made meanwhile.
        const repo = (await lockConnection(tx, event)) ?? (await lockConnection(tx, event));
        if (!repo) return null;
        const projectRepoId = repo.id;
        const where = { projectRepoId_number: { projectRepoId, number } };

        // Nothing when the record exists: `count` tells the two apart.
        const { count } = await tx.pullRequest.createMany({
          data: [{ projectRepoId, number, githubId: event.githubId, ...snapshot }],
          skipDuplicates: true,
        });
        await tx.$queryRaw`
          SELECT id FROM pull_requests
          WHERE project_repo_id = ${projectRepoId}::uuid AND number = ${number}
          FOR UPDATE`;
        const { id: pullRequestId, ...stored } = await tx.pullRequest.findUniqueOrThrow({
          where,
          select: { id: true, ...SNAPSHOT },
        });
        // Read under the lock of the record: another attempt of this delivery has ended or waits.
        const delivery = { deliveryId: event.deliveryId };
        const marked = await tx.githubDelivery.count({
          where: { ...delivery, appliedAt: { not: null } },
        });
        await tx.githubDelivery.updateMany({ where: delivery, data: { appliedAt: new Date() } });
        // An older event carries an older name, and a retry has written its own already.
        if (marked === 0) {
          const at = snapshot.githubUpdatedAt;
          await tx.projectRepo.updateMany({
            where: { id: projectRepoId, githubUpdatedAt: { lte: at } },
            data: { ...event.repository, githubUpdatedAt: at },
          });
        }
        const result = { projectRepoId, projectId: repo.projectId, pullRequestId };
        const prev = count === 1 ? null : stored;
        const next = prev ? nextSnapshot(prev, snapshot, event.action, marked > 0) : stored;
        if (!next) return { ...result, applied: false, prev, next: stored, links: null };
        if (prev) await tx.pullRequest.update({ where, data: next, select: { id: true } });
        // With every event that is applied, whatever its action: each carries the whole text, and
        // an `edited` that a later push has overtaken is never applied itself.
        const links = await syncTaskLinks(tx, {
          projectId: repo.projectId,
          pullRequestId,
          text: { ...next, branch: next.headRef, body: event.body },
          firstSight: prev === null,
        });
        return { ...result, applied: true, prev, next, links };
      }),
    );
  }
}
