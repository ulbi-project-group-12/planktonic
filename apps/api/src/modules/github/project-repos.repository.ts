import { Injectable } from '@nestjs/common';
import type { RepoRuleTargets, UpdateRepoRules } from '@app/contracts';
import type { ChannelAccessFacts } from '../../core/access/access.service.js';
import { type AuditActor, AuditService } from '../../core/audit/audit.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type {
  ChannelRole,
  ChannelType,
  Prisma,
  RepoVisibility,
} from '../../generated/prisma/client.js';
import { firstColumnOfCategory } from '../tasks/task-status.repository.js';
import type { GithubRepository } from './github-app.service.js';
import {
  type CanManage,
  lockManager,
  type ManageRefusal,
  type ManagerRoles,
  type ManagerScope,
} from './project-manager.repository.js';

export interface RepoGuards {
  canManage: CanManage;
  canReadChannel: (facts: ChannelAccessFacts) => boolean;
}

/**
 * Called in the transaction that is about to change who sees the repository or to disconnect it,
 * while the connection is locked and still as it was (UL-333).
 */
export type BeforeAccessChange = (
  projectRepoId: string,
  tx: Prisma.TransactionClient,
) => Promise<void>;

export interface NewProjectRepo extends GithubRepository {
  installationId: string;
  repoId: string;
  notifyChannelId: string;
  /** `CHANNEL` (the column's default) when absent. */
  visibility?: RepoVisibility | undefined;
}

/** An absent field stays as it is. */
export interface ConnectionChanges {
  notifyChannelId?: string | undefined;
  visibility?: RepoVisibility | undefined;
  /** Only the switches named here change. */
  rules?: UpdateRepoRules | undefined;
  /** The repository they were chosen for: refused when another one is connected by now. */
  repoId?: string | undefined;
}

/**
 * The repository connected to a project (UL-314). Every writer of `project_repos` takes its locks
 * in one order: the caller's memberships, the project (only when connecting, as there is no
 * connection row to lock yet), the `project_repos` row, and the notification channel last. Connecting
 * then takes a key lock on the installation; its events (`InstallationEventsRepository`) hold that row
 * before any connection.
 */
@Injectable()
export class ProjectReposRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  findByProject(projectId: string) {
    return this.prisma.projectRepo.findUnique({
      where: { projectId },
      select: {
        id: true,
        repoId: true,
        fullName: true,
        isPrivate: true,
        visibility: true,
        rules: true,
        notifyChannel: {
          select: {
            id: true,
            name: true,
            type: true,
            workspaceId: true,
            projectId: true,
            archivedAt: true,
          },
        },
      },
    });
  }

  /** The columns the automatic moves go to, by the same rule as the moves themselves. */
  async findRuleTargets(projectId: string): Promise<RepoRuleTargets> {
    const target = async (category: 'REVIEW' | 'DONE') => {
      const column = await firstColumnOfCategory(this.prisma, projectId, category);
      return column && { name: column.name };
    };
    const [review, done] = await Promise.all([target('REVIEW'), target('DONE')]);
    return { review, done };
  }

  connect(
    scope: ManagerScope,
    repo: NewProjectRepo,
    guards: RepoGuards,
  ): Promise<
    | 'done'
    | ManageRefusal
    | 'project_connected'
    | 'repo_connected'
    | 'channel_invalid'
    | 'installation_gone'
  > {
    const { projectId, userId } = scope;
    return this.manage(scope, guards.canManage, async (tx, roles) => {
      // Two admins of one project at once: the second waits here, then sees the first one's row.
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR NO KEY UPDATE`;
      if (await tx.projectRepo.findUnique({ where: { projectId }, select: { id: true } })) {
        return 'project_connected';
      }
      if (!(await lockChannel(tx, scope, roles, repo.notifyChannelId, guards))) {
        return 'channel_invalid';
      }
      const { fullName, isPrivate, notifyChannelId, visibility } = repo;
      const installationId = BigInt(repo.installationId);
      const repoId = BigInt(repo.repoId);
      // The App can have been removed since GitHub was asked. Held until the commit, so that the event
      // about it waits and then finds this connection (UL-1024).
      const [installation] = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM github_installations WHERE id = ${installationId} FOR KEY SHARE`;
      if (!installation) return 'installation_gone';
      // The project is free and locked, so the only row to collide with holds the same repository,
      // also one that another transaction is inserting: the insert waits for its outcome.
      const { count } = await tx.projectRepo.createMany({
        data: {
          projectId,
          installationId,
          repoId,
          fullName,
          isPrivate,
          notifyChannelId,
          visibility,
          connectedById: userId,
        },
        skipDuplicates: true,
      });
      return count === 1 ? 'done' : 'repo_connected';
    });
  }

  update(
    scope: ManagerScope,
    { notifyChannelId, visibility, rules, repoId }: ConnectionChanges,
    guards: RepoGuards & { beforeAccessChange: BeforeAccessChange },
  ): Promise<'done' | ManageRefusal | 'not_connected' | 'repo_changed' | 'channel_invalid'> {
    const { projectId } = scope;
    return this.manage(scope, guards.canManage, async (tx, roles) => {
      const [repo] = await tx.$queryRaw<
        {
          id: string;
          repoId: bigint;
          rules: Prisma.JsonObject;
          visibility: RepoVisibility;
          notifyChannelId: string | null;
        }[]
      >`
        SELECT id, repo_id AS "repoId", rules, visibility, notify_channel_id AS "notifyChannelId"
        FROM project_repos
        WHERE project_id = ${projectId}::uuid FOR NO KEY UPDATE`;
      if (!repo) return 'not_connected';
      if (repoId !== undefined && repo.repoId !== BigInt(repoId)) return 'repo_changed';
      if (
        notifyChannelId !== undefined &&
        !(await lockChannel(tx, scope, roles, notifyChannelId, guards))
      ) {
        return 'channel_invalid';
      }
      if (
        (visibility ?? repo.visibility) !== repo.visibility ||
        (notifyChannelId ?? repo.notifyChannelId) !== repo.notifyChannelId
      ) {
        await guards.beforeAccessChange(repo.id, tx);
      }
      await tx.projectRepo.update({
        where: { id: repo.id },
        data: {
          notifyChannelId,
          visibility,
          // Over what is stored, as read under the row lock: two admins who turn different
          // switches both win, and a key this version does not know stays.
          ...(rules ? { rules: { ...repo.rules, ...rules } } : {}),
        },
      });
      return 'done';
    });
  }

  /** Nothing connected is not an error: the caller wanted exactly that. */
  disconnect(
    scope: ManagerScope,
    canManage: CanManage,
    beforeAccessChange: BeforeAccessChange,
  ): Promise<'done' | ManageRefusal> {
    const { projectId, userId } = scope;
    return this.manage(scope, canManage, async (tx) => {
      // The lock of the delete, taken first: nobody changes the connection between the two.
      const [repo] = await tx.$queryRaw<DeletedConnection[]>`
        SELECT id, project_id AS "projectId", repo_id AS "repoId",
          installation_id AS "installationId"
        FROM project_repos WHERE project_id = ${projectId}::uuid FOR UPDATE`;
      if (!repo) return 'done' as const;
      await beforeAccessChange(repo.id, tx);
      await deleteConnection(tx, this.audit, repo, { actor: { kind: 'user', userId } });
      return 'done' as const;
    });
  }

  private manage<T>(
    scope: ManagerScope,
    canManage: CanManage,
    write: (tx: Prisma.TransactionClient, roles: ManagerRoles) => Promise<T>,
  ): Promise<T | ManageRefusal> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const roles = await lockManager(tx, scope, canManage);
        return typeof roles === 'string' ? roles : write(tx, roles);
      }),
    );
  }
}

export interface DeletedConnection {
  id: string;
  projectId: string;
  repoId: bigint;
  installationId: bigint;
}

/**
 * The one way a connection ends, by a person or by the system when GitHub took the repository away
 * (UL-1024): its pull requests and what hangs on them go with the row, and the audit log keeps who
 * and why. Ids only: a repository's name may itself be confidential. Call it with the row locked
 * `FOR UPDATE`, after reading who sees the repository.
 */
export async function deleteConnection(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  { id, projectId, repoId, installationId }: DeletedConnection,
  { actor, reason }: { actor: AuditActor; reason?: string },
): Promise<void> {
  await tx.projectRepo.deleteMany({ where: { id } });
  await audit.record(tx, {
    actor,
    action: 'github.repo_disconnected',
    target: { type: 'project', id: projectId },
    before: { repoId, installationId },
    reason,
  });
}

/**
 * Locks the channel, so it cannot be archived before the commit, and says whether it is an active
 * channel of this very project that the caller reads. A DM or a group belongs to no project.
 */
async function lockChannel(
  tx: Prisma.TransactionClient,
  { projectId, userId }: ManagerScope,
  roles: ManagerRoles,
  channelId: string,
  { canReadChannel }: RepoGuards,
): Promise<boolean> {
  const [channel] = await tx.$queryRaw<
    { workspaceId: string; projectId: string | null; type: ChannelType; archivedAt: Date | null }[]
  >`
    SELECT workspace_id AS "workspaceId", project_id AS "projectId", type,
      archived_at AS "archivedAt"
    FROM channels WHERE id = ${channelId}::uuid
    FOR SHARE
  `;
  if (channel?.projectId !== projectId || channel.archivedAt !== null) return false;
  const [member] = await tx.$queryRaw<{ role: ChannelRole }[]>`
    SELECT role FROM channel_members
    WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
    FOR SHARE
  `;
  return canReadChannel({
    channel: { id: channelId, ...channel },
    ...roles,
    channelRole: member?.role ?? null,
  });
}
