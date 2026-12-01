import { Injectable } from '@nestjs/common';
import type { CreateChannelRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  ChannelRole,
  ChannelType,
  Prisma,
  type ProjectRole,
} from '../../generated/prisma/client.js';

const channelSelect = {
  id: true,
  name: true,
  description: true,
  type: true,
} satisfies Prisma.ChannelSelect;

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

/** Prisma access for channels (STACK §3.1). */
@Injectable()
export class ChannelsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findAllIds(): Promise<string[]> {
    const rows = await this.prisma.channel.findMany({ select: { id: true } });
    return rows.map((row) => row.id);
  }

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true },
    });
  }

  /**
   * The named channels of `ids` (already filtered to the ones the caller may read), by name the
   * way projects are ordered (Cyrillic before Latin), the id breaking ties.
   */
  listByIds(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    const uuids = ids.map((id) => Prisma.sql`${id}::uuid`);
    return this.prisma.$queryRaw<
      { id: string; name: string | null; description: string; type: ChannelType }[]
    >`
      SELECT id, name, description, type FROM channels
      WHERE id IN (${Prisma.join(uuids)})
      ORDER BY lower(name COLLATE "ru-x-icu"), id
    `;
  }

  private async lockPrivateChannel(tx: Prisma.TransactionClient, slug: string, channelId: string) {
    const [channel] = await tx.$queryRaw<
      {
        workspaceId: string;
        projectId: string;
        archivedAt: Date | null;
      }[]
    >`
      SELECT c.workspace_id AS "workspaceId", c.project_id AS "projectId",
             c.archived_at AS "archivedAt"
      FROM channels c JOIN workspaces w ON w.id = c.workspace_id
      WHERE c.id = ${channelId}::uuid AND w.slug = ${slug}
        AND c.type = 'PRIVATE' AND c.project_id IS NOT NULL
      FOR UPDATE OF c
    `;
    return channel;
  }

  private lockActiveProjectMembers(
    tx: Prisma.TransactionClient,
    channel: { workspaceId: string; projectId: string },
    userIds: string[],
  ) {
    return tx.$queryRaw<{ id: string }[]>`
      SELECT u.id
      FROM users u
      JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ${channel.workspaceId}::uuid
      JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = ${channel.projectId}::uuid
      WHERE u.id IN (${Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`))}) AND u.deactivated_at IS NULL
      ORDER BY u.id
      FOR SHARE OF u, wm, pm
    `;
  }

  async createInvite(
    slug: string,
    channelId: string,
    userId: string,
    recipientId: string,
    ttlMs: number,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const activeMembers = await this.lockActiveProjectMembers(tx, channel, [userId, recipientId]);
      const memberships = await tx.$queryRaw<{ userId: string; role: ChannelRole }[]>`
        SELECT user_id AS "userId", role FROM channel_members
        WHERE channel_id = ${channelId}::uuid AND user_id IN (${userId}::uuid, ${recipientId}::uuid)
        ORDER BY user_id
        FOR SHARE
      `;
      const actor = memberships.find((member) => member.userId === userId);
      if (!actor || !activeMembers.some((member) => member.id === userId))
        return 'channel_not_found';
      if (actor.role !== ChannelRole.ADMIN || channel.archivedAt) return 'forbidden';
      if (!activeMembers.some((member) => member.id === recipientId)) return 'recipient_not_found';
      if (memberships.some((member) => member.userId === recipientId)) return 'already_member';

      const existing = await tx.channelInvite.findUnique({
        where: { channelId_recipientId: { channelId, recipientId } },
      });
      const now = Date.now();
      if (existing && existing.expiresAt.getTime() > now) return existing;
      if (existing) await tx.channelInvite.delete({ where: { id: existing.id } });
      return tx.channelInvite.create({
        data: { channelId, recipientId, createdById: userId, expiresAt: new Date(now + ttlMs) },
      });
    });
  }

  async acceptInvite(slug: string, channelId: string, inviteId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel || channel.archivedAt) return 'not_found';

      const invite = await tx.channelInvite.findFirst({
        where: { id: inviteId, channelId, recipientId: userId },
        select: { id: true, expiresAt: true },
      });
      if (!invite) return 'not_found';

      const activeMembers = await this.lockActiveProjectMembers(tx, channel, [userId]);
      if (activeMembers.length === 0) return 'not_found';
      if (invite.expiresAt.getTime() <= Date.now()) return 'expired';

      await tx.channelMember.createMany({
        data: { channelId, userId, role: ChannelRole.MEMBER },
        skipDuplicates: true,
      });
      await tx.channelInvite.delete({ where: { id: invite.id } });
      return tx.channel.findUniqueOrThrow({ where: { id: channelId }, select: channelSelect });
    });
  }

  async listMembers(slug: string, channelId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return null;

      const activeMembers = await this.lockActiveProjectMembers(tx, channel, [userId]);
      if (activeMembers.length === 0) return null;

      const activeProjectUser = {
        deactivatedAt: null,
        workspaceMemberships: { some: { workspaceId: channel.workspaceId } },
        projectMemberships: { some: { projectId: channel.projectId } },
      } satisfies Prisma.UserWhereInput;

      const members = await tx.channelMember.findMany({
        where: { channelId, user: activeProjectUser },
        select: { userId: true, role: true, user: { select: { name: true } } },
        orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
      });
      const actor = members.find((member) => member.userId === userId);
      if (!actor) return null;

      const isAdmin = actor.role === ChannelRole.ADMIN;
      const canInvite = isAdmin && channel.archivedAt === null;
      const candidates = canInvite
        ? await tx.user.findMany({
            where: { ...activeProjectUser, channelMemberships: { none: { channelId } } },
            select: { id: true, name: true },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
          })
        : [];
      return {
        canInvite,
        inviteCandidates: candidates.map(({ id, name }) => ({ userId: id, name })),
        members: members.map((member) => ({
          userId: member.userId,
          name: member.user.name,
          role: member.role,
          canRemove: isAdmin && member.userId !== userId,
        })),
      };
    });
  }

  async removeMember(slug: string, channelId: string, actorId: string, targetId: string) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const activeMembers = await this.lockActiveProjectMembers(tx, channel, [actorId]);
      if (activeMembers.length === 0) return 'channel_not_found';

      const [actor] = await tx.$queryRaw<{ role: ChannelRole }[]>`
        SELECT role FROM channel_members
        WHERE channel_id = ${channelId}::uuid AND user_id = ${actorId}::uuid
        FOR SHARE
      `;
      if (!actor) return 'channel_not_found';
      if (actor.role !== ChannelRole.ADMIN || actorId === targetId) return 'forbidden';

      const removed = await tx.channelMember.deleteMany({
        where: { channelId, userId: targetId },
      });
      return removed.count === 0 ? 'member_not_found' : 'removed';
    });
  }

  /**
   * A project channel and its creator as `Channel ADMIN` (ADR-0002 §1) in one
   * transaction. The project membership is re-read under a row lock: the creator may have been
   * removed since the service checked `channel.create`, and a row written after their removal
   * would leave them a channel they can still administrate. The user row is share-locked too, so
   * a deactivation (ADR-0002, rule P-2) waits for this transaction instead of slipping in before the insert.
   *
   * Returns `undefined` when the membership is gone (the caller answers 404), `null` when the
   * name is taken (a 409 field error), the channel row otherwise.
   */
  async createChannel(
    workspaceId: string,
    projectId: string,
    { name, description, type }: CreateChannelRequest,
    userId: string,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [membership] = await tx.$queryRaw<{ role: ProjectRole }[]>`
          SELECT pm.role FROM project_members pm
          JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
            AND u.deactivated_at IS NULL
          FOR UPDATE OF pm FOR SHARE OF u
        `;
        if (!membership) return undefined;
        return tx.channel.create({
          data: {
            workspaceId,
            projectId,
            type,
            name,
            description,
            createdById: userId,
            members: { create: { userId, role: ChannelRole.ADMIN } },
          },
          select: channelSelect,
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_VIOLATION
      ) {
        const [existing] = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM channels
          WHERE workspace_id = ${workspaceId}::uuid
            AND type IN ('PUBLIC', 'PRIVATE')
            AND lower(name) = lower(${name})
          LIMIT 1
        `;
        if (existing) return null;
      }
      throw error;
    }
  }
}
