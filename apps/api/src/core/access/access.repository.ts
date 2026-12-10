import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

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
   * The platform facts of an active account (ADR-0007 §2), read fresh on every check so a revoked
   * role stops working with the next request. `null` for an unknown or deactivated account.
   */
  findPlatformAccount(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId, deactivatedAt: null },
      select: { platformRole: true, totpEnabledAt: true },
    });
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
  async listReadableChannelIds(userId: string, workspaceId: string, projectId?: string) {
    const inProject = projectId ? Prisma.sql`AND c.project_id = ${projectId}::uuid` : Prisma.empty;
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM channels c
      WHERE c.workspace_id = ${workspaceId}::uuid ${inProject}
        AND ${this.readableBy(userId)}
    `;
  }

  /**
   * Readable channels across every workspace the user belongs to. The workspace membership and
   * the account being active are part of the query: a channel of a workspace the user has left
   * is not listed even if their project or channel rows are still there.
   */
  async listAllReadableChannelIds(userId: string) {
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM channels c
      JOIN workspace_members wm
        ON wm.workspace_id = c.workspace_id AND wm.user_id = ${userId}::uuid
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE ${this.readableBy(userId)}
    `;
  }

  /**
   * Every active user who may read the channel, by the same SQL rule (`<!here>`, UL-235). `client`
   * is the caller's transaction.
   */
  async findChannelReaders(channelId: string, client: Prisma.TransactionClient = this.prisma) {
    return client.$queryRaw<{ id: string }[]>`
      SELECT wm.user_id AS id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE c.id = ${channelId}::uuid AND ${this.readableBy(Prisma.raw('wm.user_id'))}
    `;
  }

  /**
   * Which of `userIds` may read the channel: active workspace members passing the same SQL rule as
   * the channel lists and the event recipients. `client` is the caller's transaction when the
   * answer must be read in it (the mentions of a send, UL-234).
   */
  async findChannelReadersAmong(
    channelId: string,
    userIds: readonly string[],
    client: Prisma.TransactionClient = this.prisma,
  ) {
    if (userIds.length === 0) return [];
    return client.$queryRaw<{ id: string }[]>`
      SELECT wm.user_id AS id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE c.id = ${channelId}::uuid
        AND wm.user_id = ANY(${[...userIds]}::uuid[])
        AND ${this.readableBy(Prisma.raw('wm.user_id'))}
    `;
  }

  /**
   * The live sessions of the active workspace members who may read the channel, by the same SQL
   * rule as the channel lists: a session neither revoked nor expired (`sessions` index on
   * `user_id, revoked_at, expires_at`).
   */
  async listReaderSessionIds(channelId: string) {
    return this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM channels c
      JOIN workspace_members wm ON wm.workspace_id = c.workspace_id
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      JOIN sessions s ON s.user_id = wm.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
      WHERE c.id = ${channelId}::uuid AND ${this.readableBy(Prisma.raw('wm.user_id'))}
    `;
  }
}
