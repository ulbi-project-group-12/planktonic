import { Injectable } from '@nestjs/common';
import {
  type ChannelRole,
  type ChannelType,
  Prisma,
  type ProjectRole,
  type RepoVisibility,
  type WsRole,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Postgres cancels the socket check's query itself after this long, which frees its connection.
 * Transaction-local, so product queries keep no limit (prisma.service.ts). Below the 5 s after
 * which Prisma gives the transaction up by itself, without cancelling its query.
 */
export const LIVE_SESSIONS_STATEMENT_TIMEOUT_MS = 4000;

@Injectable()
export class AccessRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findWorkspaceRole(userId: string, workspaceId: string) {
    const membership = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId }, user: { deactivatedAt: null } },
      select: { role: true },
    });
    return membership?.role ?? null;
  }

  async isActiveUser(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId, deactivatedAt: null },
      select: { id: true },
    });
    return user !== null;
  }

  /**
   * The platform facts of an active account and of the session making the request (ADR-0007 §2,
   * §4), read fresh on every check in one statement so a revoked role or a closed Admin Mode stops
   * working with the next request. `null` for an unknown or deactivated account; `adminModeUntil`
   * is null unless that very session, still live, has the mode open.
   */
  async findPlatformAccount(userId: string, sessionId: string | undefined) {
    const account = await this.prisma.user.findUnique({
      where: { id: userId, deactivatedAt: null },
      select: {
        platformRole: true,
        totpEnabledAt: true,
        sessions: {
          // An empty id list matches nothing: no session, no Admin Mode.
          where: { id: { in: sessionId ? [sessionId] : [] }, revokedAt: null },
          select: { adminModeUntil: true, expiresAt: true },
        },
      },
    });
    if (!account) return null;
    const session = account.sessions[0];
    return {
      platformRole: account.platformRole,
      totpEnabledAt: account.totpEnabledAt,
      adminModeUntil: session ? session.adminModeUntil : null,
    };
  }

  async findProjectRole(userId: string, workspaceId: string, projectId: string) {
    const membership = await this.prisma.projectMember.findUnique({
      where: {
        projectId_userId: { projectId, userId },
        project: { workspaceId },
        user: { deactivatedAt: null },
      },
      select: { role: true },
    });
    return membership?.role ?? null;
  }

  /**
   * The roles the user has at each of these projects, by the conditions of `findWorkspaceRole` and
   * `findProjectRole`, in one read for all of them.
   */
  async listProjectRoles(userId: string, projectIds: readonly string[]) {
    const own = { where: { userId, user: { deactivatedAt: null } }, select: { role: true } };
    const projects = await this.prisma.project.findMany({
      where: { id: { in: [...projectIds] } },
      select: { id: true, workspace: { select: { members: own } }, members: own },
    });
    return projects.map(({ id, workspace, members }) => ({
      projectId: id,
      workspaceRole: workspace.members[0]?.role ?? null,
      projectRole: members[0]?.role ?? null,
    }));
  }

  /** The channel row every access decision and 404 is made on, plus the fields responses need. */
  async findChannel(channelId: string) {
    return this.prisma.channel.findUnique({
      where: { id: channelId },
      select: {
        id: true,
        type: true,
        workspaceId: true,
        projectId: true,
        name: true,
        description: true,
        archivedAt: true,
      },
    });
  }

  /**
   * What `canSeeRepo` decides on: the connection, its channel and the person's roles, in one
   * statement and so from one snapshot. Read apart, a channel the connection has just left could
   * meet a membership of it that is newer. No role at all for a deactivated account (P-2).
   */
  async findRepoFacts(
    userId: string,
    projectRepoId: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const [row] = await client.$queryRaw<
      {
        projectId: string;
        visibility: RepoVisibility;
        workspaceId: string;
        channelId: string | null;
        channelType: ChannelType | null;
        channelProjectId: string | null;
        workspaceRole: WsRole | null;
        projectRole: ProjectRole | null;
        channelRole: ChannelRole | null;
      }[]
    >`
      SELECT r.project_id AS "projectId", r.visibility, p.workspace_id AS "workspaceId",
        c.id AS "channelId", c.type AS "channelType", c.project_id AS "channelProjectId",
        wm.role AS "workspaceRole", pm.role AS "projectRole", cm.role AS "channelRole"
      FROM project_repos r
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN channels c ON c.id = r.notify_channel_id AND c.workspace_id = p.workspace_id
      LEFT JOIN users u ON u.id = ${userId}::uuid AND u.deactivated_at IS NULL
      LEFT JOIN workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.user_id = u.id
      LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = u.id
      LEFT JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = u.id
      WHERE r.id = ${projectRepoId}::uuid
    `;
    if (!row) return null;
    const { projectId, visibility, workspaceId, channelId, channelType, ...rest } = row;
    const { channelProjectId, workspaceRole, projectRole, channelRole } = rest;
    const notifyChannel =
      channelId === null || channelType === null
        ? null
        : { id: channelId, type: channelType, workspaceId, projectId: channelProjectId };
    const repo = { projectId, visibility, notifyChannel };
    return { repo, workspaceRole, projectRole, channelRole };
  }

  async findChannelRole(userId: string, channelId: string) {
    const membership = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId }, user: { deactivatedAt: null } },
      select: { role: true },
    });
    return membership?.role ?? null;
  }

  async hasActiveDirectMessagePeer(userId: string, channelId: string, workspaceId: string) {
    const peer = await this.prisma.channelMember.findFirst({
      where: {
        channelId,
        userId: { not: userId },
        user: { deactivatedAt: null, workspaceMemberships: { some: { workspaceId } } },
      },
      select: { userId: true },
    });
    return peer !== null;
  }

  /**
   * The reading rule of ADR-0002 §4 as SQL: a `PUBLIC` channel to members of its project, a
   * `PRIVATE` one to channel members who are also project members, a `DM` or `GROUP` to its
   * channel members. Every list below filters by it, so a channel list and the recipients of the
   * channel's realtime events (ADR-0006) cannot disagree.
   */
  private readableBy(userId: string | Prisma.Sql) {
    const id = typeof userId === 'string' ? Prisma.sql`${userId}::uuid` : userId;
    return Prisma.sql`(
      (c.type = 'PUBLIC' AND EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = c.project_id AND pm.user_id = ${id}
      ))
      OR (c.type = 'PRIVATE' AND EXISTS (
        SELECT 1 FROM channel_members cm
        WHERE cm.channel_id = c.id AND cm.user_id = ${id}
      ) AND EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = c.project_id AND pm.user_id = ${id}
      ))
      OR (c.type IN ('DM', 'GROUP') AND EXISTS (
        SELECT 1 FROM channel_members cm
        WHERE cm.channel_id = c.id AND cm.user_id = ${id}
      ))
    )`;
  }

  /** Readable channels of one workspace. The workspace membership is checked by the caller. */
  async listReadableChannelIds(
    userId: string,
    workspaceId: string,
    projectId?: string,
    publicOnly = false,
  ) {
    const inProject = projectId ? Prisma.sql`AND c.project_id = ${projectId}::uuid` : Prisma.empty;
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM channels c
      WHERE c.workspace_id = ${workspaceId}::uuid ${inProject}
        AND ${this.readableBy(userId)} ${this.onlyPublic(publicOnly)}
    `;
  }

  /**
   * The projects of one workspace the user is a member of, by the conditions of `findProjectRole`.
   * The workspace membership is checked by the caller.
   */
  async listMemberProjectIds(userId: string, workspaceId: string, projectId?: string) {
    return this.prisma.projectMember.findMany({
      where: {
        userId,
        ...(projectId === undefined ? {} : { projectId }),
        project: { workspaceId },
        user: { deactivatedAt: null },
      },
      select: { projectId: true },
    });
  }

  /**
   * Readable channels across every workspace the user belongs to. The workspace membership and
   * the account being active are part of the query: a channel of a workspace the user has left
   * is not listed even if their project or channel rows are still there.
   */
  /** ADR-0007 §7.4: an impersonation session lists PUBLIC channels only. */
  private onlyPublic(publicOnly: boolean) {
    return publicOnly ? Prisma.sql`AND c.type = 'PUBLIC'` : Prisma.empty;
  }

  async listAllReadableChannelIds(userId: string, publicOnly = false) {
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM channels c
      JOIN workspace_members wm
        ON wm.workspace_id = c.workspace_id AND wm.user_id = ${userId}::uuid
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE ${this.readableBy(userId)} ${this.onlyPublic(publicOnly)}
    `;
  }

  /**
   * The live sessions of the active workspace members who may read the channel, by the same SQL
   * rule as the channel lists: a session neither revoked nor expired (`sessions` index on
   * `user_id, revoked_at, expires_at`). An impersonation session (ADR-0007 §7.5) gets events of
   * PUBLIC channels only, and only while its row is open and the admin's own session is alive and
   * in Admin Mode: revoking the parent stops the events, not just the REST calls.
   */
  async listReaderSessionIds(channelId: string) {
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      JOIN sessions s ON s.user_id = wm.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
      WHERE c.id = ${channelId}::uuid AND ${this.readableBy(Prisma.raw('wm.user_id'))}
        AND (s.impersonator_id IS NULL OR (c.type = 'PUBLIC' AND ${this.liveImpersonation()}))
    `;
  }

  /**
   * The recipients of `listReaderSessionIds` that are not support sessions, and only while the
   * channel is the notification channel of `projectRepoId`, when given (UL-330).
   */
  async listPeopleSessionIds({
    channelId,
    projectRepoId,
  }: {
    channelId: string;
    projectRepoId?: string;
  }) {
    const ofRepo =
      projectRepoId === undefined
        ? Prisma.empty
        : Prisma.sql`AND EXISTS (
            SELECT 1 FROM project_repos r
            WHERE r.id = ${projectRepoId}::uuid AND r.notify_channel_id = c.id
              AND r.project_id = c.project_id
          )`;
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      JOIN sessions s ON s.user_id = wm.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
      WHERE c.id = ${channelId}::uuid AND ${this.readableBy(Prisma.raw('wm.user_id'))}
        AND s.impersonator_id IS NULL ${ofRepo}
    `;
  }

  /**
   * The sessions among `ids` that are neither revoked nor expired, of active users. Rejects when
   * the database takes longer than LIVE_SESSIONS_STATEMENT_TIMEOUT_MS.
   */
  async listLiveSessionIds(ids: string[]) {
    const [, live] = await this.prisma.$transaction([
      // set_config(..., true) is SET LOCAL with a bind parameter, as in prisma.health.ts.
      this.prisma
        .$queryRaw`SELECT set_config('statement_timeout', ${String(LIVE_SESSIONS_STATEMENT_TIMEOUT_MS)}, true)`,
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT s.id FROM sessions s
        JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
        WHERE s.id = ANY(${ids}::uuid[]) AND s.revoked_at IS NULL AND s.expires_at > now()
      `,
    ]);
    return live;
  }

  /**
   * The impersonation session `s` (ADR-0007 §7.5) is open, its parent session is alive and in
   * Admin Mode, and the admin is active: revoking the parent stops the events, not just the REST
   * calls.
   */
  private liveImpersonation() {
    return Prisma.sql`EXISTS (
          SELECT 1 FROM impersonations i
          JOIN sessions parent ON parent.id = s.parent_session_id
          JOIN users a ON a.id = s.impersonator_id
          WHERE i.session_id = s.id AND i.ended_at IS NULL
            AND parent.revoked_at IS NULL AND parent.expires_at > now()
            AND parent.admin_mode_until > now()
            AND a.deactivated_at IS NULL AND a.platform_role IS NOT NULL
        )`;
  }

  /**
   * The live sessions of the users who may read the tasks of a project (UL-285): active workspace
   * members who are members of the project, the `project.task.read` rule (`canReadTaskFacts`).
   * With `channelId`, only those who may also read that channel, by the same `readableBy` rule,
   * in the same query: one snapshot, so a membership change cannot fall between two reads.
   * Same session filter as `listReaderSessionIds`: an impersonation session gets the event only
   * with a PUBLIC `channelId` and a live impersonation; without a channel (`task:updated`) there is
   * no PUBLIC channel to allow it by, so it gets none. The project member is `task_member`, not
   * `pm`: `readableBy` declares its own `project_members pm`, which would shadow an outer `pm`
   * and turn the reader check into `pm.user_id = pm.user_id`.
   */
  async listProjectTaskReaderSessionIds(projectId: string, channelId?: string) {
    const inChannel = channelId
      ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM channels c
          WHERE c.id = ${channelId}::uuid AND c.workspace_id = p.workspace_id
            AND ${this.readableBy(Prisma.raw('task_member.user_id'))}
        )`
      : Prisma.empty;
    const impersonationAllowed = channelId
      ? Prisma.sql`(EXISTS (
          SELECT 1 FROM channels pc WHERE pc.id = ${channelId}::uuid AND pc.type = 'PUBLIC'
        ) AND ${this.liveImpersonation()})`
      : Prisma.sql`FALSE`;
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM projects p
      JOIN project_members task_member ON task_member.project_id = p.id
      JOIN workspace_members wm
        ON wm.workspace_id = p.workspace_id AND wm.user_id = task_member.user_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      JOIN sessions s ON s.user_id = wm.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
      WHERE p.id = ${projectId}::uuid ${inChannel}
        AND (s.impersonator_id IS NULL OR ${impersonationAllowed})
    `;
  }

  /**
   * `canSeeRepoFacts` as SQL: the active workspace members who are members of the repository's
   * project and, under `CHANNEL`, read its notification channel. The project member is `viewer`,
   * not `pm`, for the reason given at `listProjectTaskReaderSessionIds`.
   */
  async listRepoViewerIds(projectRepoId: string, client: Prisma.TransactionClient = this.prisma) {
    return client.$queryRaw<{ id: string }[]>`
      SELECT viewer.user_id AS id FROM project_repos r
      JOIN projects p ON p.id = r.project_id
      JOIN project_members viewer ON viewer.project_id = p.id
      JOIN workspace_members wm
        ON wm.workspace_id = p.workspace_id AND wm.user_id = viewer.user_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE r.id = ${projectRepoId}::uuid
        AND (r.visibility = 'PROJECT' OR (r.visibility = 'CHANNEL' AND EXISTS (
          SELECT 1 FROM channels c
          WHERE c.id = r.notify_channel_id
            AND c.project_id = p.id AND c.workspace_id = p.workspace_id
            AND ${this.readableBy(Prisma.raw('viewer.user_id'))}
        )))
    `;
  }

  /**
   * Every active workspace member who may read the channel, by the same SQL rule as the channel
   * lists and event recipients: the people `<!here>` mentions (UL-235). `client` is a
   * transaction's, to decide inside it.
   */
  async listChannelReaders(channelId: string, client: Prisma.TransactionClient = this.prisma) {
    return client.$queryRaw<{ id: string }[]>`
      SELECT wm.user_id AS id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE c.id = ${channelId}::uuid
        AND ${this.readableBy(Prisma.raw('wm.user_id'))}
    `;
  }

  /**
   * Which of `userIds` may read the channel: active workspace members, by the same SQL rule as
   * the channel lists and event recipients. `client` is a transaction's, to decide inside it.
   */
  async filterChannelReaders(
    channelId: string,
    userIds: readonly string[],
    client: Prisma.TransactionClient = this.prisma,
  ) {
    return client.$queryRaw<{ id: string }[]>`
      SELECT wm.user_id AS id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE c.id = ${channelId}::uuid
        AND wm.user_id = ANY(${userIds}::uuid[])
        AND ${this.readableBy(Prisma.raw('wm.user_id'))}
    `;
  }
}
