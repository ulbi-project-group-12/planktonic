import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import {
  type CanManage,
  lockManager,
  type ManageRefusal,
  type ManagerScope,
} from '../project-manager.repository.js';
import { syncTaskLinks } from './pull-request-links.repository.js';
import { NO_EVENT_SEEN, type PullRequestSnapshot } from './pull-request-payload.js';
import { ciStateOf, mergeSuites, type Reviewer } from './pull-request-status.js';
import { readStoredSuites, syncReviewRequests } from './pull-request-status.repository.js';

/** Whose link it is, and between what. */
export interface ManualLinkScope extends ManagerScope {
  taskId: string;
  /** The connection the caller was allowed to see before the transaction. */
  projectRepoId: string;
}

/** A pull request as GitHub has just described it. */
export interface FetchedPullRequest {
  githubId: bigint;
  snapshot: PullRequestSnapshot;
  body: string | null;
  requestedReviewers: Reviewer[];
}

/** The rules of AccessService, asked again on what the transaction has locked. */
export interface ManualLinkGuards {
  canWriteTask: CanManage;
  canSeeRepo: (projectRepoId: string, tx: Prisma.TransactionClient) => Promise<boolean>;
}

type Refusal = ManageRefusal | 'not_connected' | 'repo_changed' | 'task_not_found';

/** Undoes the transaction, with the record it may have made. */
class TaskGone extends Error {}

/** `unchanged`: it was so already. `pullRequestId` is null when there is no such record. */
export type ManualLinkResult =
  Refusal | { status: 'changed' | 'unchanged'; pullRequestId: string | null };

interface Connection {
  id: string;
  projectId: string;
  repoId: bigint;
  installationId: bigint;
  notifyChannelId: string | null;
}

/**
 * The links people make by hand (UL-334). The lock order is that of the events (README "GitHub App
 * for development") after the caller's memberships: the `project_repos` row, the pull request, the
 * task, the links. So a paste and an event of one repository go one after another, as do two pastes.
 */
@Injectable()
export class ManualLinksRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Links the pull request. `unknown`: it has no record, and `fetched` was not given to make one.
   * A link from the text keeps its source and stays the one that may move the task; a new one moves
   * nothing. A record that an event made meanwhile wins over `fetched`.
   */
  link(
    scope: ManualLinkScope,
    number: number,
    guards: ManualLinkGuards,
    fetched?: FetchedPullRequest,
  ): Promise<ManualLinkResult | 'unknown'> {
    const { taskId, userId } = scope;
    return this.write(scope, guards, async (tx, connection) => {
      const pullRequestId =
        (await lockPullRequest(tx, scope, Prisma.sql`number = ${number}`)) ??
        (fetched && (await this.store(tx, connection, scope, number, fetched)));
      if (!pullRequestId) return 'unknown';
      await lockTask(tx, scope);
      const where = { taskId_pullRequestId: { taskId, pullRequestId } };
      const stored = await tx.taskPullRequest.findUnique({ where, select: { manual: true } });
      if (stored?.manual) return { status: 'unchanged', pullRequestId };
      const byHand = { manual: true, linkedById: userId };
      await tx.taskPullRequest.upsert({
        where,
        create: { taskId, pullRequestId, source: 'MANUAL', drives: false, ...byHand },
        update: byHand,
      });
      return { status: 'changed', pullRequestId };
    });
  }

  /** Takes back what a person linked; a link the text of the pull request supports as well stays. */
  unlink(scope: ManualLinkScope, id: string, guards: ManualLinkGuards): Promise<ManualLinkResult> {
    const { taskId } = scope;
    return this.write(scope, guards, async (tx) => {
      const pullRequestId = await lockPullRequest(tx, scope, Prisma.sql`id = ${id}::uuid`);
      if (!pullRequestId) return { status: 'unchanged', pullRequestId };
      await lockTask(tx, scope);
      const link = { taskId, pullRequestId, manual: true };
      const { count: removed } = await tx.taskPullRequest.deleteMany({
        where: { ...link, source: 'MANUAL' },
      });
      const { count: kept } = await tx.taskPullRequest.updateMany({
        where: link,
        data: { manual: false, linkedById: null },
      });
      return { status: removed + kept > 0 ? 'changed' : 'unchanged', pullRequestId };
    });
  }

  private write<T>(
    scope: ManualLinkScope,
    guards: ManualLinkGuards,
    write: (tx: Prisma.TransactionClient, connection: Connection) => Promise<T>,
  ): Promise<T | Refusal> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const roles = await lockManager(tx, scope, guards.canWriteTask);
        if (typeof roles === 'string') return roles;
        const [connection] = await tx.$queryRaw<Connection[]>`
          SELECT id, project_id AS "projectId", repo_id AS "repoId",
            installation_id AS "installationId", notify_channel_id AS "notifyChannelId"
          FROM project_repos WHERE project_id = ${scope.projectId}::uuid
          FOR NO KEY UPDATE`;
        if (!connection) return 'not_connected';
        // The caller's own place in the notification channel, which can decide the next answer.
        await tx.$queryRaw`
          SELECT 1 FROM channel_members
          WHERE channel_id = ${connection.notifyChannelId}::uuid AND user_id = ${scope.userId}::uuid
          FOR SHARE`;
        if (!(await guards.canSeeRepo(connection.id, tx))) return 'not_connected';
        if (connection.id !== scope.projectRepoId) return 'repo_changed';
        return write(tx, connection);
      }),
    ).catch((error: unknown) => {
      if (error instanceof TaskGone) return 'task_not_found';
      throw error;
    });
  }

  /**
   * Makes the record as an event would, with the tasks its text names, but moves nothing and marks
   * it as not seen by any event: its first one is then judged as if there were no record.
   */
  private async store(
    tx: Prisma.TransactionClient,
    connection: Connection,
    { projectId, taskId }: ManualLinkScope,
    number: number,
    { githubId, snapshot, body, requestedReviewers }: FetchedPullRequest,
  ): Promise<string> {
    const { headSha, headRef, githubUpdatedAt } = snapshot;
    const ciSuites = mergeSuites({}, headSha, await readStoredSuites(tx, connection, headSha));
    const { id } = await tx.pullRequest.create({
      data: {
        ...snapshot,
        projectRepoId: connection.id,
        number,
        githubId,
        ciSuites,
        ciState: ciStateOf(ciSuites, headSha),
        movesAt: NO_EVENT_SEEN,
      },
      select: { id: true },
    });
    await syncReviewRequests(tx, id, {
      firstSight: true,
      listed: requestedReviewers,
      unrequested: null,
      at: githubUpdatedAt,
      sameSecond: false,
      reviews: {},
    });
    await syncTaskLinks(tx, {
      projectId,
      pullRequestId: id,
      text: { ...snapshot, branch: headRef, body },
      firstSight: true,
      alsoLock: taskId,
    });
    return id;
  }
}

async function lockPullRequest(
  tx: Prisma.TransactionClient,
  { projectRepoId }: ManualLinkScope,
  which: Prisma.Sql,
): Promise<string | null> {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM pull_requests
    WHERE project_repo_id = ${projectRepoId}::uuid AND ${which}
    FOR UPDATE`;
  return row?.id ?? null;
}

async function lockTask(
  tx: Prisma.TransactionClient,
  { projectId, taskId }: ManualLinkScope,
): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM tasks WHERE id = ${taskId}::uuid AND project_id = ${projectId}::uuid
    FOR UPDATE`;
  if (rows.length === 0) throw new TaskGone();
}
