import { Injectable } from '@nestjs/common';
import type { CreateChannelRequest, DirectMessagePeer, UpdateChannelRequest } from '@app/contracts';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  ChannelRole,
  ChannelType,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';
import { isOwnForUnread, unreadCountExcludingOwn } from '../read-state/read-state.repository.js';
import { handOverPrivateChannel } from './hand-over-private-channel.repository.js';

export interface ChannelRow {
  id: string;
  name: string | null;
  description: string;
  type: ChannelType;
  archivedAt: Date | null;
}

/** A group found by the client's key of its creation (UL-1038). */
export interface KeyedGroupRow {
  id: string;
  type: ChannelType;
  workspaceId: string;
  projectId: string | null;
  clientRequestHash: string | null;
}

/** The caller's read pointer, unread count and unread mentions of a listed channel (UL-229/236). */
export interface UnreadRow {
  lastReadSeq: bigint;
  unreadCount: bigint;
  mentionCount: bigint;
}

/**
 * The relation select that brings the caller's read pointer along with a channel in the same
 * Prisma query (no query per channel). No row means nothing read (ADR-0003 "How seq works" §4).
 */
function readStateSelect(userId: string) {
  return {
    lastSeq: true,
    readStates: { where: { userId }, select: { lastReadSeq: true }, take: 1 },
  } satisfies Prisma.ChannelSelect;
}

function toUnread(
  channel: { id: string; lastSeq: bigint; readStates: { lastReadSeq: bigint }[] },
  mentions: ReadonlyMap<string, bigint>,
  ownMessages: ReadonlyMap<string, bigint>,
): UnreadRow {
  const lastReadSeq = channel.readStates[0]?.lastReadSeq ?? 0n;
  const unread = channel.lastSeq - lastReadSeq - (ownMessages.get(channel.id) ?? 0n);
  return {
    lastReadSeq,
    unreadCount: unread > 0n ? unread : 0n,
    mentionCount: mentions.get(channel.id) ?? 0n,
  };
}

const channelSelect = {
  id: true,
  name: true,
  description: true,
  type: true,
  archivedAt: true,
} satisfies Prisma.ChannelSelect;

function directMessagePeerSelect(workspaceId: string) {
  return {
    id: true,
    name: true,
    deactivatedAt: true,
    workspaceMemberships: { where: { workspaceId }, select: { userId: true } },
  } satisfies Prisma.UserSelect;
}

function toDirectMessagePeer(
  user: Prisma.UserGetPayload<{
    select: ReturnType<typeof directMessagePeerSelect>;
  }>,
): DirectMessagePeer {
  return {
    userId: user.id,
    name: user.name,
    active: user.deactivatedAt === null && user.workspaceMemberships.length > 0,
  };
}

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

/** Prisma's error code for a failed raw query. */
const RAW_QUERY_ERROR = 'P2010';

/** PostgreSQL error code for a unique-constraint violation. */
const PG_UNIQUE_VIOLATION = '23505';

/** The partial unique index on channel names per workspace. */
const CHANNEL_NAME_INDEX = 'channels_workspace_named_name_key';

interface PgUniqueViolationCause {
  originalCode?: string;
  kind?: string;
  constraint?: { index?: string } | string;
}

function isNameUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === UNIQUE_VIOLATION) {
    const target = (error.meta as { target?: string | string[] } | undefined)?.target;
    return Array.isArray(target)
      ? target.includes(CHANNEL_NAME_INDEX)
      : target === CHANNEL_NAME_INDEX;
  }
  if (error.code !== RAW_QUERY_ERROR) return false;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const meta = error.meta as Record<string, unknown> | undefined;
  const driverError = meta?.driverAdapterError as { cause?: PgUniqueViolationCause } | undefined;
  const cause = driverError?.cause;
  if (!cause) return false;
  if (cause.originalCode !== PG_UNIQUE_VIOLATION) return false;
  const indexName =
    typeof cause.constraint === 'string' ? cause.constraint : cause.constraint?.index;
  return indexName === CHANNEL_NAME_INDEX;
}

/**
 * The "remove a member" row of ADR-0002 §6 for a PRIVATE channel: its admin, and nobody themself.
 * One rule for the removal, `canRemove` in the roster and who is shown the blocked members.
 */
function mayRemoveChannelMember(
  actorRole: ChannelRole | null,
  actorId: string,
  targetId: string,
): boolean {
  return actorRole === ChannelRole.ADMIN && actorId !== targetId;
}

/** Prisma access for channels (STACK §3.1). */
@Injectable()
export class ChannelsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The key of the channel's project for the details response (UL-283), or null outside projects. */
  async findProjectKey(projectId: string) {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { key: true },
    });
    return project?.key ?? null;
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

  private lockActiveWorkspaceMembers(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userIds: readonly string[],
  ) {
    return tx.$queryRaw<{ user_id: string }[]>`
      SELECT wm.user_id FROM workspace_members wm
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE wm.workspace_id = ${workspaceId}::uuid
        AND wm.user_id IN (${Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY wm.user_id
      FOR SHARE OF wm, u`;
  }

  async openDirectMessage(workspaceId: string, actorId: string, peerId: string) {
    const participants = [actorId, peerId].sort();
    const dmKey = [workspaceId, ...participants].join(':');

    const open = (afterConflict: boolean) =>
      this.prisma.$transaction(async (tx) => {
        const members = await this.lockActiveWorkspaceMembers(tx, workspaceId, participants);
        if (!members.some(({ user_id }) => user_id === actorId))
          return 'workspace_not_found' as const;
        if (actorId === peerId) return 'self' as const;
        if (members.length !== 2) return 'peer_not_found' as const;

        const existing = await tx.channel.findUnique({
          where: { dmKey },
          select: { id: true },
        });
        if (existing) return { channelId: existing.id, created: false };
        if (afterConflict) return null;

        const channel = await tx.channel.create({
          data: {
            workspaceId,
            createdById: actorId,
            type: ChannelType.DM,
            dmKey,
            members: {
              create: participants.map((userId) => ({ userId, role: ChannelRole.MEMBER })),
            },
          },
          select: { id: true },
        });
        return { channelId: channel.id, created: true };
      });

    try {
      return await open(false);
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== UNIQUE_VIOLATION
      ) {
        throw error;
      }
      // The failed transaction is aborted. Read the winner in a fresh transaction, with access
      // checked again in case either participant left while the losing request waited.
      const existing = await open(true);
      if (existing === null) throw error;
      return existing;
    }
  }

  /**
   * The group this author made under the client's key (UL-1038), in whichever workspace. Never call it
   * inside the transaction that failed on the key: Postgres has aborted that one.
   */
  findGroupByClientRequestId(
    createdById: string,
    clientRequestId: string,
  ): Promise<KeyedGroupRow | null> {
    return this.prisma.channel.findUnique({
      where: { createdById_clientRequestId: { createdById, clientRequestId } },
      select: { id: true, type: true, workspaceId: true, projectId: true, clientRequestHash: true },
    });
  }

  /**
   * Creates a group of the author and the chosen people. Of two simultaneous requests with one
   * `clientRequestId` the second waits at the unique index and, once the first commits, rejects with
   * its violation and stores nothing. The service then reads the group of the first
   * (`findGroupByClientRequestId`).
   */
  createGroupConversation(
    workspaceId: string,
    actorId: string,
    selectedUserIds: readonly string[],
    key?: { clientRequestId: string; clientRequestHash: string },
  ) {
    const creatorId = actorId.toLowerCase();
    const participants = [
      ...new Set([creatorId, ...selectedUserIds.map((id) => id.toLowerCase())]),
    ];

    return this.prisma.$transaction(async (tx) => {
      const members = await this.lockActiveWorkspaceMembers(tx, workspaceId, participants);
      if (!members.some(({ user_id }) => user_id === creatorId))
        return 'workspace_not_found' as const;
      if (participants.length < 3 || participants.length !== selectedUserIds.length + 1)
        return 'invalid_participants' as const;
      if (members.length !== participants.length) return 'member_not_found' as const;

      const channel = await tx.channel.create({
        data: {
          workspaceId,
          createdById: creatorId,
          type: ChannelType.GROUP,
          ...key,
          members: {
            create: participants.map((userId) => ({ userId, role: ChannelRole.MEMBER })),
          },
        },
        select: { id: true },
      });
      return { channelId: channel.id };
    });
  }

  async listDirectMessages(workspaceId: string, userId: string) {
    const conversations = await this.prisma.channel.findMany({
      where: {
        workspaceId,
        type: ChannelType.DM,
        members: { some: { userId } },
        workspace: { members: { some: { userId, user: { deactivatedAt: null } } } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        ...readStateSelect(userId),
        members: {
          where: { userId: { not: userId } },
          select: { user: { select: directMessagePeerSelect(workspaceId) } },
          take: 1,
        },
      },
    });
    const [mentions, ownMessages] = await Promise.all([
      this.countUnreadMentions(
        userId,
        conversations.map((conversation) => conversation.id),
      ),
      this.countOwnMessagesAfterRead(userId, conversations),
    ]);
    return conversations.flatMap((conversation) => {
      const [member] = conversation.members;
      return member
        ? [
            {
              channelId: conversation.id,
              peer: toDirectMessagePeer(member.user),
              ...toUnread(conversation, mentions, ownMessages),
            },
          ]
        : [];
    });
  }

  async listGroupConversations(workspaceId: string, userId: string) {
    const groups = await this.prisma.channel.findMany({
      where: {
        workspaceId,
        type: ChannelType.GROUP,
        members: { some: { userId } },
        workspace: { members: { some: { userId, user: { deactivatedAt: null } } } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        ...readStateSelect(userId),
        members: {
          where: { userId: { not: userId } },
          orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
          select: { user: { select: directMessagePeerSelect(workspaceId) } },
        },
      },
    });
    const [mentions, ownMessages] = await Promise.all([
      this.countUnreadMentions(
        userId,
        groups.map((group) => group.id),
      ),
      this.countOwnMessagesAfterRead(userId, groups),
    ]);
    return groups.map((group) => ({
      channelId: group.id,
      participants: group.members.map(({ user }) => toDirectMessagePeer(user)),
      ...toUnread(group, mentions, ownMessages),
    }));
  }

  /**
   * `userId`'s unread mentions in each of `channelIds` (UL-236): their `mentions` rows above the
   * read pointer, by channel. One grouped query for a whole list on the `(user_id, channel_id,
   * seq)` index; a channel without unread mentions is absent from the map.
   */
  private async countUnreadMentions(
    userId: string,
    channelIds: readonly string[],
  ): Promise<Map<string, bigint>> {
    if (channelIds.length === 0) return new Map();
    const rows = await this.prisma.$queryRaw<{ channelId: string; mentionCount: bigint }[]>`
      SELECT m.channel_id AS "channelId", count(*) AS "mentionCount"
      FROM mentions m
      LEFT JOIN channel_read_states rs ON rs.channel_id = m.channel_id AND rs.user_id = m.user_id
      WHERE m.user_id = ${userId}::uuid
        AND m.channel_id IN (${Prisma.join(channelIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND m.seq > COALESCE(rs.last_read_seq, 0)
      GROUP BY m.channel_id
    `;
    return new Map(rows.map((row) => [row.channelId, row.mentionCount]));
  }

  /**
   * The caller's own messages (`isOwnForUnread`) above their pointer in each listed channel
   * (UL-787): the positions that the `last_seq − last_read_seq` span counts but that must not be
   * unread. One grouped query for the whole list; every channel carries its already fetched pointer and `lastSeq` as one
   * VALUES row, so the answer matches that first query's snapshot even when a send lands before this
   * one. The planner can use one `(channel_id, author_id, seq)` index range per channel. No N+1.
   */
  private async countOwnMessagesAfterRead(
    userId: string,
    channels: readonly { id: string; lastSeq: bigint; readStates: { lastReadSeq: bigint }[] }[],
  ): Promise<Map<string, bigint>> {
    if (channels.length === 0) return new Map();
    const reads = channels.map(
      (channel) =>
        Prisma.sql`(${channel.id}::uuid, ${channel.readStates[0]?.lastReadSeq ?? 0n}::bigint, ${channel.lastSeq}::bigint)`,
    );
    const rows = await this.prisma.$queryRaw<{ channelId: string; ownCount: bigint }[]>`
      SELECT m.channel_id AS "channelId", count(*) AS "ownCount"
      FROM (VALUES ${Prisma.join(reads)}) AS rs (channel_id, last_read_seq, last_seq)
      JOIN messages m ON m.channel_id = rs.channel_id
        AND ${isOwnForUnread(Prisma.raw('m'), Prisma.sql`${userId}::uuid`)}
        AND m.seq > rs.last_read_seq
        AND m.seq <= rs.last_seq
      GROUP BY m.channel_id
    `;
    return new Map(rows.map((row) => [row.channelId, row.ownCount]));
  }

  async findDirectMessagePeer(workspaceId: string, channelId: string, userId: string) {
    const member = await this.prisma.channelMember.findFirst({
      where: { channelId, userId: { not: userId } },
      select: { user: { select: directMessagePeerSelect(workspaceId) } },
    });
    return member ? toDirectMessagePeer(member.user) : undefined;
  }

  /** The participants of a group other than `userId`, in the order the group list shows them. */
  async findGroupParticipants(workspaceId: string, channelId: string, userId: string) {
    const members = await this.prisma.channelMember.findMany({
      where: { channelId, userId: { not: userId } },
      orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
      select: { user: { select: directMessagePeerSelect(workspaceId) } },
    });
    return members.map(({ user }) => toDirectMessagePeer(user));
  }

  /**
   * A transaction that locks its channel row `FOR UPDATE` and then membership rows, run again when
   * PostgreSQL picks it as a deadlock victim. A project or workspace removal holds the membership
   * first, and its insert of a missing `voice_access_states` row takes `FOR KEY SHARE` on the
   * channel through the foreign key (UL-767), so the two can wait for each other. `run` reads every
   * fact it decides on inside the transaction, so a repeat sees the committed removal.
   */
  private changeUnderChannelLock<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return withDeadlockRetry(() => this.prisma.$transaction(run));
  }

  /**
   * Update a manageable channel inside a transaction: re-read the channel and the memberships
   * under row locks, re-apply the management rule, refuse to touch an archived channel, and
   * atomically set `archivedAt` from the database clock. Returns:
   * - `undefined` when the channel does not exist or belongs to another workspace (404);
   * - `'forbidden'` when the re-read roles no longer allow management, including an archived
   *   channel (403);
   * - `null` when the new name collides with another channel in the workspace (409);
   * - the updated row on success.
   */
  async updateChannel(
    channelId: string,
    workspaceId: string,
    userId: string,
    input: UpdateChannelRequest,
    canUpdate: (params: {
      channelType: ChannelType;
      archivedAt: Date | null;
      workspaceRole: WsRole | null;
      projectRole: ProjectRole | null;
      channelRole: ChannelRole | null;
    }) => boolean,
  ): Promise<ChannelRow | undefined | null | 'forbidden'> {
    try {
      return await this.changeUnderChannelLock(async (tx) => {
        const [channel] = await tx.$queryRaw<
          {
            id: string;
            workspace_id: string;
            project_id: string | null;
            type: ChannelType;
            archived_at: Date | null;
            name: string | null;
          }[]
        >`
        SELECT id, workspace_id, project_id, type, archived_at, name
        FROM channels
        WHERE id = ${channelId}::uuid
        FOR UPDATE
      `;
        if (channel?.workspace_id !== workspaceId) return undefined;

        // The roles only need to stay unchanged until the commit, so they are read `FOR SHARE`,
        // the same strength the send transaction uses: a role change or removal waits for this
        // transaction, while sends of the same user elsewhere in the workspace do not. Sequential
        // on purpose: an interactive transaction runs on one connection anyway.
        const workspaceMember = await tx.$queryRaw<{ role: WsRole }[]>`
          SELECT wm.role FROM workspace_members wm
          JOIN users u ON u.id = wm.user_id
          WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
            AND u.deactivated_at IS NULL
          FOR SHARE OF wm, u
        `;
        const projectMember =
          channel.project_id === null
            ? []
            : await tx.$queryRaw<{ role: ProjectRole }[]>`
              SELECT role FROM project_members
              WHERE project_id = ${channel.project_id}::uuid AND user_id = ${userId}::uuid
              FOR SHARE
            `;
        const channelMember = await tx.$queryRaw<{ role: ChannelRole }[]>`
          SELECT role FROM channel_members
          WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
          FOR SHARE
        `;

        if (
          !canUpdate({
            channelType: channel.type,
            archivedAt: channel.archived_at,
            workspaceRole: workspaceMember[0]?.role ?? null,
            projectRole: projectMember[0]?.role ?? null,
            channelRole: channelMember[0]?.role ?? null,
          })
        ) {
          return 'forbidden';
        }

        if (input.name !== undefined) {
          const [conflict] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM channels
          WHERE workspace_id = ${workspaceId}::uuid
            AND type IN ('PUBLIC', 'PRIVATE')
            AND lower(name) = lower(${input.name})
            AND id != ${channelId}::uuid
          LIMIT 1
        `;
          if (conflict) return null;
        }

        const [updated] = await tx.$queryRaw<
          {
            id: string;
            name: string | null;
            description: string;
            type: ChannelType;
            archived_at: Date | null;
          }[]
        >`
        UPDATE channels
        SET
          name = COALESCE(${input.name ?? null}, name),
          description = COALESCE(${input.description ?? null}, description),
          archived_at = CASE WHEN ${input.archived === true} THEN now() ELSE archived_at END
        WHERE id = ${channelId}::uuid
        RETURNING id, name, description, type, archived_at
      `;
        if (!updated) return undefined;
        if (input.archived === true) {
          await tx.channelInvite.deleteMany({ where: { channelId } });
        }
        return {
          id: updated.id,
          name: updated.name,
          description: updated.description,
          type: updated.type,
          archivedAt: updated.archived_at,
        };
      });
    } catch (error) {
      if (isNameUniqueViolation(error)) {
        // Two concurrent renames may race for the same name; the pre-check already verified the
        // name was free, so the unique-index violation can only mean the same collision.
        return null;
      }
      throw error;
    }
  }

  /**
   * The named channels of `ids` (already filtered to the ones the caller may read), by name the
   * way projects are ordered (Cyrillic before Latin), the id breaking ties. Each comes with
   * `userId`'s read pointer and unread count — the seq positions above the pointer except the
   * caller's own messages (UL-229, UL-787) — joined in the same query: one round trip for the whole
   * list, however many channels it has. Own messages and unread mentions (UL-236) are correlated
   * counts on their `(channel/user, channel, seq)` indexes, one index range per listed channel inside
   * the same statement.
   */
  listByIds(ids: readonly string[], userId: string) {
    if (ids.length === 0) return Promise.resolve([]);
    const uuids = ids.map((id) => Prisma.sql`${id}::uuid`);
    return this.prisma.$queryRaw<(ChannelRow & UnreadRow)[]>`
      SELECT c.id, c.name, c.description, c.type, c.archived_at AS "archivedAt",
        COALESCE(rs.last_read_seq, 0) AS "lastReadSeq",
        ${unreadCountExcludingOwn(
          userId,
          Prisma.raw('c.id'),
          Prisma.raw('c.last_seq'),
          Prisma.raw('COALESCE(rs.last_read_seq, 0)'),
        )} AS "unreadCount",
        (
          SELECT count(*) FROM mentions m
          WHERE m.user_id = ${userId}::uuid AND m.channel_id = c.id
            AND m.seq > COALESCE(rs.last_read_seq, 0)
        ) AS "mentionCount"
      FROM channels c
      LEFT JOIN channel_read_states rs ON rs.channel_id = c.id AND rs.user_id = ${userId}::uuid
      WHERE c.id IN (${Prisma.join(uuids)})
      ORDER BY lower(c.name COLLATE "ru-x-icu"), c.id
    `;
  }

  /**
   * The project PRIVATE channel `channelId` under `slug`, row-locked for the writes below (invite,
   * accept, revoke, remove): they decide on its archive state and memberships, so the channel row is the
   * first lock, like the update and send transactions. Read-only callers pass `lock: false`.
   */
  private lockPrivateChannel(
    tx: Prisma.TransactionClient,
    slug: string,
    channelId: string,
    { lock = true }: { lock?: boolean } = {},
  ) {
    return this.findProjectChannel(tx, slug, channelId, { lock, privateOnly: true });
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

  private async lockActiveChannelRole(
    tx: Prisma.TransactionClient,
    channel: { workspaceId: string; projectId: string },
    channelId: string,
    userId: string,
  ) {
    const activeMembers = await this.lockActiveProjectMembers(tx, channel, [userId]);
    if (activeMembers.length === 0) return null;

    const [member] = await tx.$queryRaw<{ role: ChannelRole }[]>`
      SELECT role FROM channel_members
      WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
      FOR SHARE
    `;
    return member?.role ?? null;
  }

  async createInvite(
    slug: string,
    channelId: string,
    userId: string,
    recipientId: string,
    ttlMs: number,
  ) {
    return this.changeUnderChannelLock(async (tx) => {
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

  async acceptInvite(
    slug: string,
    channelId: string,
    inviteId: string,
    userId: string,
    afterGranted?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ) {
    return this.changeUnderChannelLock(async (tx) => {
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

      const granted = await tx.channelMember.createMany({
        data: { channelId, userId, role: ChannelRole.MEMBER },
        skipDuplicates: true,
      });
      await tx.channelInvite.delete({ where: { id: invite.id } });
      if (granted.count > 0) await afterGranted?.(tx, [channel.id]);
      return tx.channel.findUniqueOrThrow({ where: { id: channelId }, select: channelSelect });
    });
  }

  async revokeInvite(slug: string, channelId: string, inviteId: string, userId: string) {
    return this.changeUnderChannelLock(async (tx) => {
      // Accept and revoke take the same channel lock before checking the invitation.
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const role = await this.lockActiveChannelRole(tx, channel, channelId, userId);
      if (!role) return 'channel_not_found';
      if (role !== ChannelRole.ADMIN) return 'forbidden';
      if (channel.archivedAt) return 'invite_not_found';

      const deleted = await tx.channelInvite.deleteMany({
        where: { id: inviteId, channelId, expiresAt: { gt: new Date() } },
      });
      return deleted.count === 0 ? 'invite_not_found' : 'revoked';
    });
  }

  private activeProjectUser({
    workspaceId,
    projectId,
  }: {
    workspaceId: string;
    projectId: string;
  }) {
    return {
      deactivatedAt: null,
      workspaceMemberships: { some: { workspaceId } },
      projectMemberships: { some: { projectId } },
    } satisfies Prisma.UserWhereInput;
  }

  async listInvites(slug: string, channelId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId, { lock: false });
      if (!channel) return 'channel_not_found';

      const actor = await tx.channelMember.findFirst({
        where: { channelId, userId, user: this.activeProjectUser(channel) },
        select: { role: true },
      });
      if (!actor) return 'channel_not_found';
      if (actor.role !== ChannelRole.ADMIN) return 'forbidden';
      if (channel.archivedAt) return [];

      return tx.channelInvite.findMany({
        where: { channelId, expiresAt: { gt: new Date() } },
        select: {
          id: true,
          recipientId: true,
          recipient: { select: { name: true } },
          expiresAt: true,
        },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      });
    });
  }

  /**
   * The project roster for PUBLIC, or the channel roster for PRIVATE.
   * A plain read without row locks: it decides nothing that is written, and locking the channel
   * row would queue every message send of the channel behind each opened members window.
   *
   * `includeBlocked` adds the members with a blocked account whom the caller may remove, marked
   * (UL-1106): nobody in a PUBLIC channel, and nothing for a caller without that right.
   */
  async listMembers(slug: string, channelId: string, userId: string, includeBlocked = false) {
    return this.prisma.$transaction(async (tx) => {
      const channel = await this.findProjectChannel(tx, slug, channelId, { lock: false });
      if (!channel) return null;

      // Only active project users are listed, so the caller is found only while they are one.
      const activeProjectUser = this.activeProjectUser(channel);

      if (channel.type === ChannelType.PUBLIC) {
        const users = await tx.user.findMany({
          where: activeProjectUser,
          select: {
            id: true,
            name: true,
            channelMemberships: { where: { channelId }, select: { role: true } },
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
        if (!users.some(({ id }) => id === userId)) return null;
        return {
          canInvite: false,
          inviteCandidates: [],
          members: users.map(({ id, name, channelMemberships }) => ({
            userId: id,
            name,
            role: channelMemberships[0]?.role ?? ChannelRole.MEMBER,
            canRemove: false,
          })),
        };
      }

      const { deactivatedAt, ...projectUser } = activeProjectUser;
      const rows = await tx.channelMember.findMany({
        where: {
          channelId,
          user: includeBlocked ? projectUser : { ...projectUser, deactivatedAt },
        },
        select: { userId: true, role: true, user: { select: { name: true, deactivatedAt: true } } },
        orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
      });
      const isBlocked = (row: (typeof rows)[number]) => row.user.deactivatedAt !== null;
      const actor = rows.find((row) => row.userId === userId && !isBlocked(row));
      if (!actor) return null;

      const canRemove = (targetId: string) => mayRemoveChannelMember(actor.role, userId, targetId);
      const members = rows.filter(
        (row) => !isBlocked(row) || (includeBlocked && canRemove(row.userId)),
      );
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
          canRemove: canRemove(member.userId),
          ...(isBlocked(member) && { blocked: true as const }),
        })),
      };
    });
  }

  async removeMember(
    slug: string,
    channelId: string,
    actorId: string,
    targetId: string,
    afterRemoved?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ) {
    return this.changeUnderChannelLock(async (tx) => {
      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const role = await this.lockActiveChannelRole(tx, channel, channelId, actorId);
      if (!role) return 'channel_not_found';
      if (!mayRemoveChannelMember(role, actorId, targetId)) return 'forbidden';

      const removed = await tx.channelMember.deleteMany({
        where: { channelId, userId: targetId },
      });
      if (removed.count === 0) return 'member_not_found';
      // Durable voice revocation + outbox in this transaction, after the membership is gone
      // and with the channel lock still held (UL-767); voice states lock last.
      await afterRemoved?.(tx, [channel.id]);
      return 'removed';
    });
  }

  /**
   * A project channel (PUBLIC or PRIVATE, or PRIVATE only), its row locked FOR UPDATE unless
   * `lock` is false. Every membership and role change takes this lock first, so they serialize
   * on the channel row before touching user, parent membership or channel member rows.
   */
  private async findProjectChannel(
    tx: Prisma.TransactionClient,
    slug: string,
    channelId: string,
    { lock = true, privateOnly = false }: { lock?: boolean; privateOnly?: boolean } = {},
  ) {
    const forUpdate = lock ? Prisma.sql`FOR UPDATE OF c` : Prisma.empty;
    const types = privateOnly ? Prisma.sql`('PRIVATE')` : Prisma.sql`('PUBLIC', 'PRIVATE')`;
    const [channel] = await tx.$queryRaw<
      {
        id: string;
        workspaceId: string;
        projectId: string;
        type: ChannelType;
        archivedAt: Date | null;
      }[]
    >`
      SELECT c.id, c.workspace_id AS "workspaceId", c.project_id AS "projectId",
             c.type, c.archived_at AS "archivedAt"
      FROM channels c JOIN workspaces w ON w.id = c.workspace_id
      WHERE c.id = ${channelId}::uuid AND w.slug = ${slug}
        AND c.type IN ${types} AND c.project_id IS NOT NULL
      ${forUpdate}
    `;
    return channel;
  }

  async updateMemberRole(
    slug: string,
    channelId: string,
    actorId: string,
    targetId: string,
    role: ChannelRole,
  ) {
    return this.changeUnderChannelLock(async (tx) => {
      // Serialize role changes with each other and with channel membership changes.
      const channel = await this.findProjectChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const participants = await tx.$queryRaw<
        { id: string; workspaceRole: WsRole; projectRole: ProjectRole }[]
      >`
        SELECT u.id, wm.role AS "workspaceRole", pm.role AS "projectRole"
        FROM users u
        JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ${channel.workspaceId}::uuid
        JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = ${channel.projectId}::uuid
        WHERE u.id IN (${actorId}::uuid, ${targetId}::uuid) AND u.deactivated_at IS NULL
        ORDER BY u.id
        FOR SHARE OF u, wm, pm
      `;
      const actor = participants.find(({ id }) => id === actorId.toLowerCase());
      if (!actor) return 'channel_not_found';

      const members = await tx.channelMember.findMany({
        where: { channelId, userId: { in: [actorId, targetId] } },
        select: { userId: true, role: true },
      });
      const actorRole = members.find(({ userId }) => userId === actor.id)?.role;
      const isPrivate = channel.type === ChannelType.PRIVATE;
      if (isPrivate && !actorRole) return 'channel_not_found';
      const canManage =
        actorRole === ChannelRole.ADMIN ||
        (!isPrivate &&
          (actor.projectRole === 'ADMIN' ||
            actor.workspaceRole === 'ADMIN' ||
            actor.workspaceRole === 'OWNER'));
      if (!canManage || channel.archivedAt !== null) return 'forbidden';

      const target = participants.find(({ id }) => id === targetId.toLowerCase());
      const targetMember = members.find(({ userId }) => userId === target?.id);
      if (!target || (isPrivate && !targetMember)) return 'member_not_found';
      const currentRole = targetMember?.role ?? ChannelRole.MEMBER;
      if (currentRole === role) return 'unchanged';

      if (currentRole === ChannelRole.ADMIN) {
        const [otherAdmin] = await tx.$queryRaw<{ id: string }[]>`
          SELECT u.id FROM channel_members cm
          JOIN users u ON u.id = cm.user_id AND u.deactivated_at IS NULL
          JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ${channel.workspaceId}::uuid
          JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = ${channel.projectId}::uuid
          WHERE cm.channel_id = ${channelId}::uuid AND cm.user_id <> ${target.id}::uuid
            AND cm.role = 'ADMIN'
          ORDER BY u.id
          LIMIT 1
          FOR SHARE OF cm, u, wm, pm
        `;
        if (!otherAdmin) return 'last_admin';
      }

      await tx.channelMember.upsert({
        where: { channelId_userId: { channelId, userId: target.id } },
        create: { channelId, userId: target.id, role },
        update: { role },
      });
      return 'updated';
    });
  }

  /**
   * The GROUP `channelId` under `slug`, its row locked FOR UPDATE like a project channel's, so a
   * leave serializes with the other membership changes of the same conversation.
   */
  private async lockGroupChannel(tx: Prisma.TransactionClient, slug: string, channelId: string) {
    const [channel] = await tx.$queryRaw<{ channelId: string; workspaceId: string }[]>`
      SELECT c.id AS "channelId", c.workspace_id AS "workspaceId"
      FROM channels c JOIN workspaces w ON w.id = c.workspace_id
      WHERE c.id = ${channelId}::uuid AND w.slug = ${slug} AND c.type = 'GROUP'
      FOR UPDATE OF c
    `;
    return channel;
  }

  /**
   * Leaves a PRIVATE channel, handing the admin role on (ADR-0002 §6), or a GROUP (UL-475). Every
   * GROUP participant is a MEMBER, so there is no role to hand on, and a group has no project:
   * the leaver must only be an active workspace member, as for reading it. The last participant
   * to leave just leaves: the group and its history stay, readable by nobody. A leaver comes back
   * only through a new GROUP.
   */
  async leaveChannel(
    slug: string,
    channelId: string,
    userId: string,
    afterRemoved?: (tx: Prisma.TransactionClient, channelIds: readonly string[]) => Promise<void>,
  ) {
    return this.changeUnderChannelLock(async (tx) => {
      const group = await this.lockGroupChannel(tx, slug, channelId);
      if (group) {
        const active = await this.lockActiveWorkspaceMembers(tx, group.workspaceId, [userId]);
        if (active.length === 0) return 'channel_not_found';
        const left = await tx.channelMember.deleteMany({ where: { channelId, userId } });
        if (left.count === 0) return 'channel_not_found';
        await afterRemoved?.(tx, [group.channelId]);
        return { result: 'removed' as const, type: ChannelType.GROUP, successorId: undefined };
      }

      const channel = await this.lockPrivateChannel(tx, slug, channelId);
      if (!channel) return 'channel_not_found';

      const role = await this.lockActiveChannelRole(tx, channel, channelId, userId);
      if (!role) return 'channel_not_found';

      await tx.channelMember.delete({ where: { channelId_userId: { channelId, userId } } });
      const successorId =
        role === ChannelRole.ADMIN
          ? await handOverPrivateChannel(tx, channel.workspaceId, {
              id: channelId,
              archived_at: channel.archivedAt,
            })
          : undefined;

      await afterRemoved?.(tx, [channel.id]);
      return { result: 'removed' as const, type: ChannelType.PRIVATE, successorId };
    });
  }

  /**
   * A project channel and its creator as `Channel ADMIN` (ADR-0002 §1) in one
   * transaction. The project membership is re-read under a row lock: the creator may have been
   * removed since the service checked `channel.create`, and a row written after their removal
   * would leave them a channel they can still administrate. The user row is share-locked too, so
   * a deactivation (ADR-0002, rule P-2) waits for this transaction instead of slipping in before the insert.
   * The workspace membership is share-locked first (the order of workspace removal): a removal
   * either commits before (the row is gone, 404) or waits for the channel and then hands its
   * admin role over (ADR-0002 §6) instead of leaving a PRIVATE channel with nobody in it.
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
        const [workspaceMember] = await tx.$queryRaw<{ role: WsRole }[]>`
          SELECT role FROM workspace_members
          WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
          FOR SHARE
        `;
        if (!workspaceMember) return undefined;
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
