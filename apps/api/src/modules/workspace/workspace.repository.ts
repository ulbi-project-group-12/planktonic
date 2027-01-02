import { Injectable } from '@nestjs/common';
import type {
  CreateProjectRequest,
  CreateWorkspaceRequest,
  InviteRole,
  UpdateProjectRequest,
  UpdateWorkspaceRequest,
} from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import { BASE_BOARD_COLUMNS } from '../../core/prisma/base-board-columns.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { ChannelType, Prisma, ProjectRole, WsRole } from '../../generated/prisma/client.js';

import { handOverPrivateChannel } from '../channels/hand-over-private-channel.repository.js';
import { type UnassignedTask, unassignMemberTasks } from '../tasks/tasks.repository.js';
import { requireActiveInvite } from './invite-status.js';

const inviteSelect = {
  id: true,
  workspaceId: true,
  role: true,
  expiresAt: true,
  revokedAt: true,
  consumedAt: true,
  createdBy: { select: { deactivatedAt: true } },
  workspace: { select: { name: true, slug: true } },
} satisfies Prisma.InviteSelect;

const projectSelect = {
  id: true,
  name: true,
  key: true,
  description: true,
} satisfies Prisma.ProjectSelect;

/**
 * ADR-0007 §1.2–1.3: a platform admin account holds no workspace roles. Locks the user's row
 * first — the same `FOR UPDATE` the role grant (UL-543) takes before it checks for memberships —
 * so a grant and a new membership cannot both pass their checks: whichever commits second sees
 * the other's write. Throws 403 `platform.admin_has_no_workspace_roles` for a role holder,
 * and 401 for an account closed since the request was let in (UL-565).
 */
async function lockActiveUserWithoutPlatformRole(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const [user] = await tx.$queryRaw<{ platform_role: string | null }[]>`
    SELECT platform_role::text AS platform_role FROM users
    WHERE id = ${userId}::uuid AND deactivated_at IS NULL FOR UPDATE
  `;
  if (!user) throw apiError(401, 'auth.unauthorized');
  if (user.platform_role !== null) throw apiError(403, 'platform.admin_has_no_workspace_roles');
}

/**
 * Share-locks the acting user's row before their membership is read (UL-565). A deactivation of the
 * account takes the same row, so either it waits for this write, or this write waits for it and
 * the membership read that follows, a new statement, no longer finds an active account.
 *
 * Lock order: channels, then users, then memberships.
 */
async function lockActor(tx: Prisma.TransactionClient, actorId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${actorId}::uuid FOR SHARE`;
}

/**
 * The role of an acting member with an active account, read under the row locks of both for a second
 * check inside a write (UL-747); null for anybody else. The locks follow the order above.
 */
export async function lockActorRole(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  actorId: string,
): Promise<WsRole | null> {
  await lockActor(tx, actorId);
  const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
    SELECT wm.role FROM workspace_members wm
    JOIN users u ON u.id = wm.user_id
    WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${actorId}::uuid
      AND u.deactivated_at IS NULL
    FOR UPDATE OF wm
  `;
  return membership?.role ?? null;
}

/**
 * UL-772: the database clock, one for every api replica. Read right after a project membership is
 * written, under its row lock, so an end is never later than the start of the next membership.
 */
async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
  return row.now;
}

@Injectable()
export class WorkspaceRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Ids of every channel in the workspace, archived ones included. */
  async listChannelIds(workspaceId: string, projectId?: string): Promise<string[]> {
    const rows = await this.prisma.channel.findMany({
      where: { workspaceId, ...(projectId ? { projectId } : {}) },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  /**
   * The DMs and groups the user takes part in. Their channel membership survives removal
   * from the workspace, so this also lists conversations when the user rejoins.
   */
  async listConversationIds(workspaceId: string, userId: string): Promise<string[]> {
    const rows = await this.prisma.channel.findMany({
      where: {
        workspaceId,
        type: { in: [ChannelType.DM, ChannelType.GROUP] },
        members: { some: { userId } },
      },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  findAllForUser(userId: string) {
    return this.prisma.workspace.findMany({
      where: { members: { some: { userId } } },
      select: { id: true, name: true, slug: true },
      orderBy: { slug: 'asc' },
    });
  }

  findBySlug(slug: string) {
    return this.prisma.workspace.findUnique({
      where: { slug },
      select: { id: true, name: true, slug: true },
    });
  }

  /**
   * Renames the workspace after re-reading the actor's role under the membership row lock
   * (UL-747): the `workspace.update` right the service checked may be gone — the member was
   * demoted or removed in between.
   */
  updateWorkspace(
    workspaceId: string,
    userId: string,
    { name }: UpdateWorkspaceRequest,
    canUpdate: (role: WsRole | null) => boolean,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const role = await lockActorRole(tx, workspaceId, userId);
      if (!role) return undefined;
      if (!canUpdate(role)) return 'forbidden' as const;
      return tx.workspace.update({
        where: { id: workspaceId },
        data: { name },
        select: { id: true, name: true, slug: true },
      });
    });
  }

  /**
   * The active members and, of the roles in `blockedRoles`, the blocked ones (UL-1106). Prisma may
   * read the accounts in a second query, so a ban between the two finds an active member's row here:
   * only a role the caller may see blocked is ever marked.
   */
  async listMembers(workspaceId: string, blockedRoles: readonly WsRole[] = []) {
    const active = { user: { deactivatedAt: null } };
    const members = await this.prisma.workspaceMember.findMany({
      where: {
        workspaceId,
        ...(blockedRoles.length > 0
          ? { OR: [active, { role: { in: [...blockedRoles] } }] }
          : active),
      },
      select: { userId: true, role: true, user: { select: { name: true, deactivatedAt: true } } },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
    });
    return members.map(({ userId, role, user }) => ({
      userId,
      role,
      name: user.name,
      blocked: blockedRoles.includes(role) && user.deactivatedAt !== null,
    }));
  }

  /**
   * The role in the workspace whatever the state of the account, for the target of a removal only
   * (UL-1097). It gives nobody a right: every access check goes through `AccessService`, where a
   * blocked account has no role (ADR-0002, rule P-2).
   */
  async findMemberRole(workspaceId: string, userId: string): Promise<WsRole | null> {
    const membership = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true },
    });
    return membership?.role ?? null;
  }

  /**
   * Removes a user from the workspace and, in the same transaction, from everything in it: the
   * project and PRIVATE channel memberships, the channel invitations, their unused invite links and
   * the assignee of their tasks in every project (UL-771). Lock order, the same as
   * `removeProjectMember`: PRIVATE channels, workspace_members, project_members, channel_members,
   * tasks (by id), and last, in `afterRemoved`, voice_access_states (by channel id, ADR-0010 §4).
   *
   * `lostProjectKeys` are the projects whose reading ended with it (UL-300): every one of the
   * workspace when `readScope` of the role under the lock is `all`, else those they were a member of.
   *
   * The actor's account must be active, the removed one may be blocked (UL-1097): its state gives
   * nothing here, so a ban or an unban at the same moment changes neither the rows nor the outcome.
   */
  removeMember(
    workspaceId: string,
    userId: string,
    currentRole: WsRole,
    actorId: string,
    canRemove: (actorRole: WsRole | null) => boolean,
    readScope: (targetRole: WsRole) => 'all' | 'member' | null,
    afterRemoved?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ): Promise<
    | {
        handedOver: { channelId: string; userId: string }[];
        affectedTasks: UnassignedTask[];
        lostProjectKeys: string[];
        /** The channels the user could read when the removal committed, blocked or not. */
        readableChannelIds: string[];
        removedAt: Date;
      }
    | 'forbidden'
    | 'conflict'
  > {
    return this.prisma.$transaction(async (tx) => {
      // The PRIVATE channels the removed user administrates, locked before the memberships: every
      // channel transaction (invite, accept, update, send) locks the channel row first, so taking
      // them in the same order cannot deadlock with those. Read again below, once the membership
      // is locked, for a channel created in between.
      const lockAdminChannels = () => tx.$queryRaw<{ id: string; archived_at: Date | null }[]>`
        SELECT c.id, c.archived_at FROM channels c
        JOIN channel_members cm ON cm.channel_id = c.id
        WHERE c.workspace_id = ${workspaceId}::uuid AND c.type = 'PRIVATE'
          AND cm.user_id = ${userId}::uuid AND cm.role = 'ADMIN'
        ORDER BY c.id
        FOR UPDATE OF c
      `;
      await lockAdminChannels();
      // Both memberships, in user id order. Only the target's row is about to go; the actor's role
      // is just re-read, so a share lock is enough. A stronger one would deadlock with a PATCH
      // that holds one of the target's tasks and assigns it to the actor (UL-771).
      const actorIdLower = actorId.toLowerCase();
      const targetIdLower = userId.toLowerCase();
      await lockActor(tx, actorId);
      const roles = new Map<string, WsRole>();
      for (const id of [...new Set([actorIdLower, targetIdLower])].sort()) {
        const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
          SELECT wm.role FROM workspace_members wm
          JOIN users u ON u.id = wm.user_id
          WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${id}::uuid
            AND (u.deactivated_at IS NULL OR wm.user_id <> ${actorIdLower}::uuid)
          ${id === targetIdLower ? Prisma.sql`FOR UPDATE OF wm` : Prisma.sql`FOR SHARE OF wm`}
        `;
        if (membership) roles.set(id, membership.role);
      }
      if (!canRemove(roles.get(actorIdLower) ?? null)) return 'forbidden';
      if (roles.get(targetIdLower) !== currentRole) return 'conflict';

      const membership = await tx.workspaceMember.deleteMany({
        where: { workspaceId, userId, role: currentRole },
      });
      if (membership.count === 0) return 'conflict';

      // createChannel share-locks the creator's workspace membership, so with it locked here no
      // new channel of theirs can appear any more; one committed after the first read (its
      // creator waited on nothing then) is caught now. Re-locking the early ones is a no-op.
      const adminChannels = await lockAdminChannels();

      // Adding somebody to a project share-locks their workspace membership, so with it locked here
      // no membership can appear between this read and the deletion.
      const lostProjects = await tx.project.findMany({
        where: {
          workspaceId,
          ...(readScope(currentRole) === 'all' ? {} : { members: { some: { userId } } }),
        },
        select: { key: true },
        orderBy: { key: 'asc' },
      });
      // By the reading rule of ADR-0002 §4, while the project and channel memberships are there.
      const member = { members: { some: { userId } } };
      const readableChannels = await tx.channel.findMany({
        where: {
          workspaceId,
          OR: [
            { type: ChannelType.PUBLIC, project: member },
            { type: ChannelType.PRIVATE, project: member, ...member },
            { type: { in: [ChannelType.DM, ChannelType.GROUP] }, ...member },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      await tx.projectMember.deleteMany({ where: { userId, project: { workspaceId } } });
      const removedAt = await databaseNow(tx);
      await tx.channelMember.deleteMany({
        where: { userId, channel: { workspaceId, type: 'PRIVATE' } },
      });
      // The members who became admin of a channel the removed user administrated (ADR-0002 §6),
      // for the caller to tell after the commit.
      const handedOver: { channelId: string; userId: string }[] = [];
      for (const channel of adminChannels) {
        const successorId = await handOverPrivateChannel(tx, workspaceId, channel);
        if (successorId) handedOver.push({ channelId: channel.id, userId: successorId });
      }
      await tx.channelInvite.deleteMany({
        where: { channel: { workspaceId }, OR: [{ recipientId: userId }, { createdById: userId }] },
      });
      // Links the removed member created stop working with them: otherwise a removed admin
      // comes straight back through their own unused invite.
      await tx.invite.updateMany({
        where: { workspaceId, createdById: userId, revokedAt: null, consumedAt: null },
        data: { revokedAt: new Date() },
      });
      const affectedTasks = await unassignMemberTasks(tx, { workspaceId }, userId, actorIdLower);
      // Every channel the member may have read loses readability: all PUBLIC and PRIVATE ones (their
      // project and channel memberships are already deleted above, so they are not narrowed), and
      // their own DM/GROUP, whose `channel_members` rows survive. A voice state also makes a DM/GROUP
      // their own: a GROUP they left through a pre-UL-767 api has no membership row and no revocation,
      // so its call may still run. Other people's DM/GROUP have neither row. Voice revocations are written in this transaction
      // (UL-767); voice states lock last, in ascending channel id order.
      const voiceChannels = await tx.channel.findMany({
        where: {
          workspaceId,
          OR: [
            { type: { in: [ChannelType.PUBLIC, ChannelType.PRIVATE] } },
            { members: { some: { userId } } },
            { voiceAccessStates: { some: { userId } } },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      await afterRemoved?.(
        tx,
        voiceChannels.map(({ id }) => id),
      );
      return {
        handedOver,
        affectedTasks,
        lostProjectKeys: lostProjects.map(({ key }) => key),
        readableChannelIds: readableChannels.map(({ id }) => id),
        removedAt,
      };
    });
  }

  /**
   * `undefined` when the member's role is not `currentRole` any more, `forbidden` when the actor's
   * role, re-read under a row lock, no longer allows the change (they transferred the workspace
   * since the check). Both memberships are locked in user id order, as in the transfer (UL-877).
   */
  changeMemberRole(
    workspaceId: string,
    userId: string,
    currentRole: WsRole,
    newRole: WsRole,
    actorId: string,
    canChange: (actorRole: WsRole | null) => boolean,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockActor(tx, actorId);
      const actorIdLower = actorId.toLowerCase();
      const targetIdLower = userId.toLowerCase();
      let actorRole: WsRole | null = null;
      for (const id of [...new Set([actorIdLower, targetIdLower])].sort()) {
        const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
          SELECT wm.role FROM workspace_members wm
          JOIN users u ON u.id = wm.user_id
          WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${id}::uuid
            AND u.deactivated_at IS NULL
          ${id === targetIdLower ? Prisma.sql`FOR NO KEY UPDATE OF wm` : Prisma.sql`FOR SHARE OF wm`}
        `;
        if (id === actorIdLower) actorRole = membership?.role ?? null;
      }
      if (!canChange(actorRole)) return 'forbidden' as const;

      const [updated] = await tx.workspaceMember.updateManyAndReturn({
        where: { workspaceId, userId, role: currentRole, user: { deactivatedAt: null } },
        data: { role: newRole },
        select: { userId: true, role: true, user: { select: { name: true } } },
      });
      return updated;
    });
  }

  async createProjectWithAdmin(
    workspaceId: string,
    { name, key, description }: CreateProjectRequest,
    userId: string,
    canCreate: (role: WsRole) => boolean,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockActor(tx, userId);
        const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
          SELECT wm.role FROM workspace_members wm
          JOIN users u ON u.id = wm.user_id
          WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
            AND u.deactivated_at IS NULL
          FOR UPDATE OF wm
        `;
        if (!membership) return undefined;
        // The role is re-read under the lock: the creator may have been demoted, or removed and
        // re-invited with a lower role, since the service checked `project.create`.
        if (!canCreate(membership.role)) return 'forbidden' as const;

        return tx.project.create({
          data: {
            workspaceId,
            name,
            key,
            description,
            members: { create: { userId, role: ProjectRole.ADMIN } },
            boardColumns: { create: [...BASE_BOARD_COLUMNS] },
          },
          select: projectSelect,
        });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.prisma.project.findUnique({
          where: { workspaceId_key: { workspaceId, key } },
          select: { id: true },
        });
        if (existing) return null;
      }
      throw error;
    }
  }

  /**
   * Projects by name the way a Russian reader expects a list: case-insensitive, in the ICU
   * Russian collation (Cyrillic, then Latin, "yo" sorted next to "ye") whatever locale the database
   * was created with; the key, unique in a workspace, breaks ties. Prisma's `orderBy` can
   * express neither the case folding nor the collation, hence the raw query.
   * `can_create_channel` marks the rows the user belongs to (the `channel.create` rule); in a
   * `memberOnly` list it is true for every row.
   */
  listProjects(workspaceId: string, userId: string, memberOnly: boolean) {
    const visibleToMember = memberOnly
      ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM project_members
          WHERE project_members.project_id = projects.id
            AND project_members.user_id = ${userId}::uuid
        )`
      : Prisma.empty;
    return this.prisma.$queryRaw<
      { id: string; name: string; key: string; description: string; can_create_channel: boolean }[]
    >`
      SELECT id, name, key, description,
        EXISTS (
          SELECT 1 FROM project_members
          WHERE project_members.project_id = projects.id
            AND project_members.user_id = ${userId}::uuid
        ) AS can_create_channel
      FROM projects
      WHERE workspace_id = ${workspaceId}::uuid ${visibleToMember}
      ORDER BY lower(name COLLATE "ru-x-icu"), key
    `;
  }

  /**
   * Changes the texts that are sent (UL-1129). `conflict` is the project as it is stored: one of them
   * holds a value that is neither expected nor the new one, and nothing was written.
   */
  updateProject(
    workspaceId: string,
    id: string,
    userId: string,
    { name, description, expected }: UpdateProjectRequest,
    canUpdate: (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean,
  ) {
    return this.prisma.$transaction(async (tx) => {
      // Match the lock order of workspace member removal.
      await lockActor(tx, userId);
      const [workspaceMember] = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT wm.role FROM workspace_members wm
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
          AND u.deactivated_at IS NULL
        FOR UPDATE OF wm
      `;
      if (!workspaceMember) return undefined;
      const [projectMember] = await tx.$queryRaw<{ role: ProjectRole }[]>`
        SELECT role FROM project_members
        WHERE project_id = ${id}::uuid AND user_id = ${userId}::uuid
        FOR UPDATE
      `;
      const projectRole = projectMember?.role ?? null;
      if (!canUpdate(workspaceMember.role, projectRole)) {
        return projectRole ? ('forbidden' as const) : undefined;
      }
      // Read under the lock the update takes anyway: a save on its way is waited for, and compared.
      const [stored] = await tx.$queryRaw<
        { id: string; name: string; key: string; description: string }[]
      >`
        SELECT id, name, key, description FROM projects
        WHERE id = ${id}::uuid AND workspace_id = ${workspaceId}::uuid
        FOR NO KEY UPDATE
      `;
      if (!stored) return undefined;
      const next = {
        name: name ?? stored.name,
        description: description ?? stored.description,
      };
      const changed = (['name', 'description'] as const).filter(
        (text) => next[text] !== stored[text],
      );
      if (changed.some((text) => expected?.[text]?.includes(stored[text]) === false)) {
        return { conflict: stored };
      }
      // Also a save sent again because its answer was lost.
      if (changed.length === 0) return stored;
      return tx.project.update({ where: { id }, data: next, select: projectSelect });
    });
  }

  /** The active members and, with `withBlocked`, the blocked ones, marked as in `listMembers`. */
  async listProjectMembers(workspaceId: string, projectId: string, withBlocked = false) {
    const members = await this.prisma.projectMember.findMany({
      where: {
        projectId,
        user: {
          ...(withBlocked ? {} : { deactivatedAt: null }),
          workspaceMemberships: { some: { workspaceId } },
        },
      },
      select: { userId: true, role: true, user: { select: { name: true, deactivatedAt: true } } },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
    });
    return members.map(({ userId, role, user }) => ({
      userId,
      role,
      name: user.name,
      blocked: withBlocked && user.deactivatedAt !== null,
    }));
  }

  listProjectMemberCandidates(workspaceId: string, projectId: string) {
    return this.prisma.workspaceMember.findMany({
      where: {
        workspaceId,
        user: { deactivatedAt: null, projectMemberships: { none: { projectId } } },
      },
      select: { userId: true, user: { select: { name: true } } },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
    });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: projectSelect,
    });
  }

  /**
   * Adds an active workspace member to a project as MEMBER, with a locked re-check of both the
   * actor's right to manage the project and the target's active workspace membership. The share
   * locks conflict with workspace member removal (FOR UPDATE), so a removal that commits first
   * makes the target no longer eligible and this transaction refuses.
   */
  async addProjectMember(
    workspaceId: string,
    projectId: string,
    actorId: string,
    targetUserId: string,
    canAdd: (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean,
    afterGranted?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ): Promise<
    | { userId: string; name: string; addedAt: Date }
    | 'not_found'
    | 'forbidden'
    | 'target_not_member'
    | 'already_member'
  > {
    return this.prisma.$transaction(async (tx) => {
      // Lock order: users first (ordered by id), then workspace_members (ordered by user_id),
      // then project_members. This matches no existing deadlock-prone path and waits on removal.
      const actorIdLower = actorId.toLowerCase();
      const targetUserIdLower = targetUserId.toLowerCase();
      const sameUser = actorIdLower === targetUserIdLower;
      const ids = sameUser ? [actorIdLower] : [actorIdLower, targetUserIdLower].sort();

      const users = await tx.$queryRaw<{ id: string; name: string; deactivated_at: Date | null }[]>`
        SELECT id, name, deactivated_at FROM users
        WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id
        FOR SHARE
      `;
      if (users.length !== ids.length || users.some((user) => user.deactivated_at !== null)) {
        return 'target_not_member';
      }

      const memberships = await tx.$queryRaw<{ user_id: string; role: WsRole }[]>`
        SELECT user_id, role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid
          AND user_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          AND role IS NOT NULL
        ORDER BY user_id
        FOR SHARE
      `;
      const actorMembership = memberships.find(({ user_id }) => user_id === actorIdLower);
      const targetMembership = sameUser
        ? actorMembership
        : memberships.find(({ user_id }) => user_id === targetUserIdLower);
      if (!actorMembership) return 'not_found';
      if (!targetMembership) return 'target_not_member';

      const projectMembers = await tx.$queryRaw<{ user_id: string; role: ProjectRole }[]>`
        SELECT user_id, role FROM project_members
        WHERE project_id = ${projectId}::uuid
          AND user_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY user_id
        FOR SHARE
      `;
      const actorProjectRole =
        projectMembers.find(({ user_id }) => user_id === actorIdLower)?.role ?? null;
      const targetProjectRole = sameUser
        ? actorProjectRole
        : (projectMembers.find(({ user_id }) => user_id === targetUserIdLower)?.role ?? null);

      if (!canAdd(actorMembership.role, actorProjectRole)) {
        return actorProjectRole === null ? 'not_found' : 'forbidden';
      }

      if (targetProjectRole !== null) return 'already_member';

      const created = await tx.projectMember.createMany({
        data: { projectId, userId: targetUserIdLower, role: ProjectRole.MEMBER },
        skipDuplicates: true,
      });
      if (created.count === 0) return 'already_member';

      // New project access grants PUBLIC channel read: rotate voice generations of the project's
      // PUBLIC channels in this transaction (UL-767).
      const publicChannels = await tx.channel.findMany({
        where: { projectId, type: ChannelType.PUBLIC },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      await afterGranted?.(
        tx,
        publicChannels.map(({ id }) => id),
      );

      const targetUser = users.find(({ id }) => id === targetUserIdLower);
      return {
        userId: targetUserIdLower,
        name: targetUser?.name ?? '',
        addedAt: await databaseNow(tx),
      };
    });
  }

  /** UL-572: changes a project member's role under row locks; actor-first access check. */
  changeProjectMemberRole(
    workspaceId: string,
    projectId: string,
    actorId: string,
    targetUserId: string,
    newRole: ProjectRole,
    canUpdate: (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean,
  ): Promise<
    | { userId: string; name: string; role: ProjectRole; changed: boolean }
    | 'not_found'
    | 'forbidden'
    | 'member_not_found'
  > {
    const actorIdLower = actorId.toLowerCase();
    const targetUserIdLower = targetUserId.toLowerCase();

    return this.prisma.$transaction(async (tx) => {
      const sameUser = actorIdLower === targetUserIdLower;
      const ids = sameUser ? [actorIdLower] : [actorIdLower, targetUserIdLower].sort();

      // 1. Active users (actor first; target state is not revealed yet).
      const users = await tx.$queryRaw<{ id: string; name: string; deactivated_at: Date | null }[]>`
        SELECT id, name, deactivated_at FROM users
        WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id
        FOR SHARE
      `;
      const actorUser = users.find(({ id }) => id === actorIdLower);
      if (actorUser?.deactivated_at !== null) return 'not_found';

      // 2. Workspace memberships.
      const memberships = await tx.$queryRaw<{ user_id: string; role: WsRole }[]>`
        SELECT user_id, role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid
          AND user_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          AND role IS NOT NULL
        ORDER BY user_id
        FOR SHARE
      `;
      const actorMembership = memberships.find(({ user_id }) => user_id === actorIdLower);
      if (!actorMembership) return 'not_found';

      // 3. Project memberships, in user id order. Only the target's row changes; the actor's role
      // is just re-read, so a share lock is enough. A stronger one could deadlock with a channel
      // leave or a channel role change, which share-lock several members and are not retried.
      const projectRoles = new Map<string, ProjectRole>();
      for (const id of ids) {
        const [membership] = await tx.$queryRaw<{ role: ProjectRole }[]>`
          SELECT role FROM project_members
          WHERE project_id = ${projectId}::uuid AND user_id = ${id}::uuid
          ${id === targetUserIdLower ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}
        `;
        if (membership) projectRoles.set(id, membership.role);
      }
      const actorProjectRole = projectRoles.get(actorIdLower) ?? null;

      // 4. Re-check the actor's right before revealing the target's state.
      if (!canUpdate(actorMembership.role, actorProjectRole)) {
        return actorProjectRole === null ? 'not_found' : 'forbidden';
      }

      // 5. Now validate the target (works for both self-change and changing another member).
      const targetUser = users.find(({ id }) => id === targetUserIdLower);
      const targetMembership = memberships.find(({ user_id }) => user_id === targetUserIdLower);
      const targetProjectRole = projectRoles.get(targetUserIdLower) ?? null;
      if (!targetMembership || targetUser?.deactivated_at !== null || targetProjectRole === null) {
        return 'member_not_found';
      }
      if (targetProjectRole === newRole) {
        return {
          userId: targetUserIdLower,
          name: targetUser.name,
          role: targetProjectRole,
          changed: false,
        };
      }
      const [updated] = await tx.projectMember.updateManyAndReturn({
        where: { projectId, userId: targetUserIdLower, role: targetProjectRole },
        data: { role: newRole },
        select: { userId: true, role: true, user: { select: { name: true } } },
      });
      if (!updated) return 'member_not_found';
      return { userId: updated.userId, name: updated.user.name, role: updated.role, changed: true };
    });
  }

  /**
   * UL-571: removes a user's project membership and, in the same transaction, every project-scoped
   * access they had: channel memberships and invitations (so an old invite cannot restore access),
   * the admin role of any PRIVATE channel they were the last admin of (ADR-0002 §6), and the
   * assignee of every project task assigned to them. The membership facts are re-read under row
   * locks; the outcome is the same as the workspace-level removal for a missing membership. Only the
   * actor's account must be active: a blocked member is removed like any other one (UL-1097).
   */
  removeProjectMember(
    workspaceId: string,
    projectId: string,
    actorId: string,
    targetUserId: string,
    mode: 'admin_remove' | 'self_leave',
    canAct: (actorWorkspaceRole: WsRole, actorProjectRole: ProjectRole | null) => boolean,
    afterRemoved?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ): Promise<
    | {
        /** The project channels the target could read when the removal committed. */
        readableChannelIds: string[];
        handedOver: { channelId: string; userId: string }[];
        affectedTasks: UnassignedTask[];
        removedAt: Date;
      }
    | 'not_found'
    | 'forbidden'
    | 'member_not_found'
  > {
    const actorIdLower = actorId.toLowerCase();
    const targetUserIdLower = targetUserId.toLowerCase();

    return this.prisma.$transaction(async (tx) => {
      // PRIVATE channels the target administrates in this project, locked first so no channel
      // transaction can deadlock with us. The list is read before the membership deletion and
      // again afterwards, so channels created in between are also handed over (ADR-0002 §6).
      const lockAdminChannels = () =>
        tx.$queryRaw<{ id: string; archived_at: Date | null }[]>`
          SELECT c.id, c.archived_at FROM channels c
          JOIN channel_members cm ON cm.channel_id = c.id
          WHERE c.project_id = ${projectId}::uuid AND c.type = 'PRIVATE'
            AND cm.user_id = ${targetUserIdLower}::uuid AND cm.role = 'ADMIN'
          ORDER BY c.id
          FOR UPDATE OF c
        `;
      const adminChannelsBefore = await lockAdminChannels();

      await lockActor(tx, actorIdLower);
      // Workspace memberships of the actor, whose account must be active, and the target. FOR SHARE is enough: this method does
      // not change workspace membership, but it must verify it is still there. The order matches
      // workspace member removal (workspace_members before project_members) so the two paths cannot
      // deadlock.
      const workspaceMemberships = await tx.$queryRaw<{ user_id: string; role: WsRole }[]>`
        SELECT wm.user_id, wm.role FROM workspace_members wm
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ${workspaceId}::uuid
          AND wm.user_id IN (${actorIdLower}::uuid, ${targetUserIdLower}::uuid)
          AND (u.deactivated_at IS NULL OR wm.user_id <> ${actorIdLower}::uuid)
        ORDER BY wm.user_id
        FOR SHARE OF wm
      `;
      const actorWorkspaceRole =
        workspaceMemberships.find(({ user_id }) => user_id === actorIdLower)?.role ?? null;
      const targetWorkspaceRole =
        workspaceMemberships.find(({ user_id }) => user_id === targetUserIdLower)?.role ?? null;
      // The actor lost the workspace since the first check: the project is no longer theirs to see.
      if (actorWorkspaceRole === null) return 'not_found';

      // Project memberships of actor and target. The actor only needs its role re-read under a
      // share lock so it can keep editing tasks while another admin removes a different member; the
      // target row is locked for update because it is about to be deleted.
      let actorProjectRole: ProjectRole | null;
      let targetProjectRole: ProjectRole | null;
      if (actorIdLower === targetUserIdLower) {
        const [membership] = await tx.$queryRaw<{ user_id: string; role: ProjectRole }[]>`
          SELECT pm.user_id, pm.role FROM project_members pm
          JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ${projectId}::uuid
            AND pm.user_id = ${targetUserIdLower}::uuid
            AND u.deactivated_at IS NULL
          FOR UPDATE OF pm
        `;
        actorProjectRole = membership?.role ?? null;
        targetProjectRole = membership?.role ?? null;
      } else {
        const [actorMembership] = await tx.$queryRaw<{ user_id: string; role: ProjectRole }[]>`
          SELECT pm.user_id, pm.role FROM project_members pm
          JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ${projectId}::uuid
            AND pm.user_id = ${actorIdLower}::uuid
            AND u.deactivated_at IS NULL
          FOR SHARE OF pm
        `;
        const [targetMembership] = await tx.$queryRaw<{ user_id: string; role: ProjectRole }[]>`
          SELECT pm.user_id, pm.role FROM project_members pm
          WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${targetUserIdLower}::uuid
          FOR UPDATE OF pm
        `;
        actorProjectRole = actorMembership?.role ?? null;
        targetProjectRole = targetMembership?.role ?? null;
      }

      // The actor's right comes first, so an actor who lost it learns nothing about the target.
      // Without a project role left they may not even see the project (ADR-0002, rule P-4).
      if (mode === 'admin_remove') {
        if (!canAct(actorWorkspaceRole, actorProjectRole)) {
          return actorProjectRole === null ? 'not_found' : 'forbidden';
        }
      } else {
        // Self-leave: the actor must be the target and hold an active project membership.
        if (actorIdLower !== targetUserIdLower) return 'forbidden';
      }
      if (targetWorkspaceRole === null || targetProjectRole === null) return 'member_not_found';

      // Delete the project membership. A concurrent removal that committed first makes this a
      // no-op and the transaction returns `member_not_found` like a repeated workspace removal.
      const deletedProjectMember = await tx.projectMember.deleteMany({
        where: { projectId, userId: targetUserIdLower },
      });
      if (deletedProjectMember.count === 0) return 'member_not_found';
      const removedAt = await databaseNow(tx);

      // createChannel share-locks the creator's workspace membership, then project_members. With
      // project_members locked above, a channel created by the target after the first read waits
      // behind us and is caught now, before its ChannelMember is deleted.
      const adminChannelsAfter = await lockAdminChannels();

      // Read under the locks: a channel created after the caller read its own list is here too.
      const readableChannels = await tx.channel.findMany({
        where: {
          projectId,
          OR: [{ type: 'PUBLIC' }, { members: { some: { userId: targetUserIdLower } } }],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });

      // All project channels the target was in, PUBLIC and PRIVATE, archived ones included.
      await tx.channelMember.deleteMany({
        where: { userId: targetUserIdLower, channel: { projectId } },
      });
      const adminChannelsById = new Map<string, { id: string; archived_at: Date | null }>();
      for (const channel of adminChannelsBefore) adminChannelsById.set(channel.id, channel);
      for (const channel of adminChannelsAfter) adminChannelsById.set(channel.id, channel);

      // Hand over the last admin role of each affected PRIVATE channel (ADR-0002 §6).
      const handedOver: { channelId: string; userId: string }[] = [];
      for (const channel of adminChannelsById.values()) {
        const successorId = await handOverPrivateChannel(tx, workspaceId, channel);
        if (successorId) handedOver.push({ channelId: channel.id, userId: successorId });
      }

      // Old invitations in project channels: remove them so a re-added member does not regain
      // access automatically (ADR-0002 §5).
      await tx.channelInvite.deleteMany({
        where: {
          channel: { projectId },
          OR: [{ recipientId: targetUserIdLower }, { createdById: targetUserIdLower }],
        },
      });

      // Clear the assignee of every project task assigned to the target and record the event.
      const affectedTasks = await unassignMemberTasks(
        tx,
        { projectId },
        targetUserIdLower,
        actorIdLower,
      );

      // Every channel of the project loses readability (PUBLIC and PRIVATE): record their durable
      // voice revocations in this transaction (UL-767). `channel:removed` is formed by the caller
      // from `readableChannelIds` (the channels the target could actually read before removal).
      const allProjectChannels = await tx.channel.findMany({
        where: { projectId },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      await afterRemoved?.(
        tx,
        allProjectChannels.map(({ id }) => id),
      );

      return {
        readableChannelIds: readableChannels.map(({ id }) => id),
        handedOver,
        affectedTasks,
        removedAt,
      };
    });
  }

  /** `false` when the creator's role, re-read under a row lock, no longer allows this invite. */
  createInvite(
    data: {
      workspaceId: string;
      createdById: string;
      role: InviteRole;
      tokenHash: string;
      expiresAt: Date;
    },
    canCreate: (role: WsRole | null) => boolean,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockActor(tx, data.createdById);
      // FOR SHARE conflicts with the FOR UPDATE of removeMember and with a role change, so a
      // removal either sees this link (and revokes it) or commits first and no link is written.
      const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT wm.role FROM workspace_members wm
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ${data.workspaceId}::uuid AND wm.user_id = ${data.createdById}::uuid
          AND u.deactivated_at IS NULL
        FOR SHARE OF wm
      `;
      if (!canCreate(membership?.role ?? null)) return false;
      await tx.invite.create({ data, select: { id: true } });
      return true;
    });
  }

  findInvite(tokenHash: string) {
    return this.prisma.invite.findUnique({ where: { tokenHash }, select: inviteSelect });
  }

  listActiveInvites(workspaceId: string) {
    return this.prisma.invite.findMany({
      where: {
        workspaceId,
        expiresAt: { gt: new Date() },
        revokedAt: null,
        consumedAt: null,
      },
      select: {
        id: true,
        role: true,
        createdAt: true,
        expiresAt: true,
        createdBy: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  findInviteById(inviteId: string) {
    return this.prisma.invite.findUnique({
      where: { id: inviteId },
      select: { id: true, workspaceId: true, role: true },
    });
  }

  /** `false` when the actor's role, re-read under a row lock, no longer allows the revocation. */
  revokeInvite(
    { id, workspaceId }: { id: string; workspaceId: string },
    actorId: string,
    canRevoke: (role: WsRole | null) => boolean,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockActor(tx, actorId);
      const [membership] = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT wm.role FROM workspace_members wm
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${actorId}::uuid
          AND u.deactivated_at IS NULL
        FOR SHARE OF wm
      `;
      if (!canRevoke(membership?.role ?? null)) return false;
      await tx.invite.updateMany({
        // A link somebody already joined through stays "used": revoking it changes nothing.
        where: { id, revokedAt: null, consumedAt: null },
        data: { revokedAt: new Date() },
      });
      return true;
    });
  }

  acceptInvite(
    tokenHash: string,
    userId: string,
    afterJoined?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockActiveUserWithoutPlatformRole(tx, userId);
      const invite = requireActiveInvite(
        await tx.invite.findUnique({ where: { tokenHash }, select: inviteSelect }),
      );
      const { workspaceId } = invite;
      const workspaceSlug = invite.workspace.slug;
      const membership = await tx.workspaceMember.createMany({
        data: { workspaceId: invite.workspaceId, userId, role: invite.role },
        skipDuplicates: true,
      });
      if (membership.count === 0)
        return { workspaceId, workspaceSlug, outcome: 'already_member' } as const;

      const now = new Date();
      const consumed = await tx.invite.updateMany({
        where: { id: invite.id, expiresAt: { gt: now }, revokedAt: null, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count === 0) {
        requireActiveInvite(
          await tx.invite.findUnique({ where: { tokenHash }, select: inviteSelect }),
          now,
        );
        throw new Error('Active invite could not be consumed');
      }

      // Rejoining a workspace restores the user's surviving DM/GROUP `channel_members` rows
      // (ADR-0002 §4): rotate their voice generations AFTER invite update (which row-locks the
      // invite) so voice states remain the last row locks taken in this transaction (UL-767).
      const conversations = await tx.channel.findMany({
        where: {
          workspaceId,
          type: { in: [ChannelType.DM, ChannelType.GROUP] },
          members: { some: { userId } },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      await afterJoined?.(
        tx,
        conversations.map(({ id }) => id),
      );

      return { workspaceId, workspaceSlug, outcome: 'joined' } as const;
    });
  }

  async createWithOwner({ name, slug }: CreateWorkspaceRequest, userId: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockActiveUserWithoutPlatformRole(tx, userId);
        return tx.workspace.create({
          data: { name, slug, members: { create: { userId, role: WsRole.OWNER } } },
          select: { id: true, name: true, slug: true },
        });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.prisma.workspace.findUnique({
          where: { slug },
          select: { id: true },
        });
        if (existing) return null;
      }
      throw error;
    }
  }
}
