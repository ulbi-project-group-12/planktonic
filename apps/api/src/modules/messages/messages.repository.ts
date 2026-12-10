import { Injectable } from '@nestjs/common';
import {
  type ChannelRole,
  type ChannelType,
  type MentionKind,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface MessageRow {
  id: string;
  seq: bigint;
  channelId: string;
  authorId: string;
  clientMsgId: string;
  body: string;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  deletedById: string | null;
  version: number;
}

/**
 * Outcome of an idempotent insert (UL-126). `created` is true only for the call that inserted the
 * row; a retry with the same `(authorId, clientMsgId)` gets the stored row and `created: false`.
 */
export interface CreateMessageRowResult {
  row: MessageRow;
  created: boolean;
  /**
   * Who got a `mentions` row in the insert transaction (UL-234). Present only when this call
   * inserted the message; a retry mentions nobody again.
   */
  mentioned?: MentionTarget[];
}

/**
 * A committed edit (UL-235): the row, and the mentions the edit added — the people who get
 * `mention:new` for it. Mentions the edit kept are not repeated, and removed ones are gone.
 */
export interface UpdatedMessage {
  row: MessageRow;
  addedMentions: MentionTarget[];
}

/** One person a message mentions, and how (UL-234, UL-235). */
export interface MentionTarget {
  userId: string;
  kind: MentionKind;
}

/**
 * Who a message body mentions, decided by the caller's access rules (UL-234, UL-235): it runs
 * inside the write transaction, so the `mentions` rows commit or roll back with the message.
 */
export type ResolveMentions = (
  tx: Prisma.TransactionClient,
  channelId: string,
) => Promise<MentionTarget[]>;

export type CreateMessageRepositoryResult = CreateMessageRowResult | 'forbidden' | null;

export type UpdateMessageRepositoryResult = UpdatedMessage | 'not_found' | 'forbidden' | 'conflict';
export type DeleteMessageRepositoryResult = MessageRow | 'not_found' | 'forbidden';

/**
 * The two access decisions an edit takes on the facts read under row locks. They are separate so a
 * caller who lost read access gets `not_found` (the message is no longer visible to them), while a
 * readable channel that does not accept writes (archived, DM with a departed peer) is `forbidden`.
 */
export interface UpdateMessageAccess {
  canRead: (facts: MessageSendFacts) => boolean;
  canSend: (facts: MessageSendFacts) => boolean;
}

/**
 * The access decisions a delete takes on the facts read under row locks: `canDelete` (readable and
 * not archived; a `DM` with a departed peer still allows it, unlike `canSend`) and `canModerate`,
 * whether the caller may remove someone else's message (UL-478, ADR-0002 §7).
 */
export interface DeleteMessageAccess {
  canRead: (facts: MessageSendFacts) => boolean;
  canDelete: (facts: MessageSendFacts) => boolean;
  canModerate: (facts: MessageSendFacts) => boolean;
}

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === UNIQUE_VIOLATION;
}

interface LockedChannelRow {
  id: string;
  type: ChannelType;
  workspace_id: string;
  project_id: string | null;
  archived_at: Date | null;
}

interface LockedUserRow {
  deactivated_at: Date | null;
}
interface WorkspaceRoleRow {
  user_id: string;
  role: WsRole;
}
interface ProjectRoleRow {
  role: ProjectRole;
}
interface ChannelRoleRow {
  role: ChannelRole;
}

type CreateTxResult =
  | { status: 'missing' }
  | { status: 'forbidden' }
  | { status: 'created'; row: MessageRow; mentioned: MentionTarget[] };

/** The only place that talks to the database for messages (STACK §3.1). */
@Injectable()
export class MessagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Newest `take` messages of the channel, oldest first. The caller asks for one more row than it
   * returns to learn whether older ones exist without a second query.
   */
  async findLatest(channelId: string, take: number): Promise<MessageRow[]> {
    const rows = await this.prisma.message.findMany({
      where: { channelId },
      orderBy: { seq: 'desc' },
      take,
    });
    return rows.reverse();
  }

  /**
   * The newest `take` messages with `seq < beforeSeq`, oldest first. Reading them in descending
   * order keeps the page contiguous even when newer rows exist; reversing restores display order.
   */
  async findBefore(channelId: string, beforeSeq: bigint, take: number): Promise<MessageRow[]> {
    const rows = await this.prisma.message.findMany({
      where: { channelId, seq: { lt: beforeSeq } },
      orderBy: { seq: 'desc' },
      take,
    });
    return rows.reverse();
  }

  /**
   * The first `take` messages of the channel with `seq > afterSeq`, oldest first (the reconnect
   * catch-up, UL-130). Served by the `(channel_id, seq)` unique index.
   */
  findAfter(channelId: string, afterSeq: bigint, take: number): Promise<MessageRow[]> {
    return this.prisma.message.findMany({
      where: { channelId, seq: { gt: afterSeq } },
      orderBy: { seq: 'asc' },
      take,
    });
  }

  /**
   * Allocates the next channel sequence number and inserts the message in one transaction.
   * The UPDATE locks the channel row, so concurrent posts get distinct, gapless numbers (a failed
   * insert rolls the number back). `last_seq` is NOT NULL DEFAULT 0, so the first message gets 1.
   *
   * Idempotent on `(authorId, clientMsgId)` (UL-126): a retry hits the unique index, the whole
   * transaction rolls back (so `last_seq` is not advanced and no number is spent), and the stored
   * row is read afterwards. The read must run outside the failed transaction: Postgres rejects every
   * statement in an aborted transaction.
   *
   * A lookup before the transaction is only a fast path: a late retry then takes no channel lock and
   * spends no transaction, so a retry storm does not queue behind real sends. It is not the guard;
   * two concurrent requests both miss it, and the index decides between them.
   *
   * The access facts are read again inside the transaction under row locks before `canSend` is
   * evaluated, so removing the author from the workspace, project, or channel cannot slip between
   * the controller-time check and the insert. Returns null when the channel does not exist and
   * `'forbidden'` when the locked facts deny the send.
   *
   * `resolveMentions` (UL-234) names who the message mentions; a `mentions` row is written for
   * each in the same transaction: a message is never committed without its mentions, nor they
   * without it.
   */
  async create(
    channelId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
    canSend: (facts: MessageSendFacts) => boolean,
    resolveMentions?: ResolveMentions,
  ): Promise<CreateMessageRepositoryResult> {
    const earlier = await this.findByKey(authorId, clientMsgId);
    if (earlier !== null) {
      return { row: earlier, created: false };
    }
    try {
      const outcome = await this.prisma.$transaction(async (tx): Promise<CreateTxResult> => {
        const facts = await this.readSendFacts(tx, channelId, authorId);
        if (facts === null) {
          return { status: 'missing' };
        }
        if (!canSend(facts)) {
          return { status: 'forbidden' };
        }
        // The channel row is locked `FOR UPDATE` in `readSendFacts` and `canSend` has seen it
        // active, so it still exists and is not archived: the archive rule lives in `canSend`
        // alone, and an empty result here would be a broken invariant, not a 404.
        const rows = await tx.$queryRaw<{ last_seq: bigint }[]>`
          UPDATE channels SET last_seq = last_seq + 1
          WHERE id = ${channelId}::uuid
          RETURNING last_seq`;
        const seq = rows[0]?.last_seq;
        if (seq === undefined) {
          throw new Error(`Channel ${channelId} vanished under its row lock`);
        }
        const row = await tx.message.create({
          // Until Markdown rendering exists, the stored plain text is the message body itself.
          data: { channelId, authorId, clientMsgId, body, bodyText: body, seq },
        });
        const mentioned =
          resolveMentions === undefined ? [] : await resolveMentions(tx, row.channelId);
        await this.insertMentions(tx, row, mentioned);
        return { status: 'created', row, mentioned };
      });
      if (outcome.status === 'missing') return null;
      if (outcome.status === 'forbidden') return 'forbidden';
      return { row: outcome.row, created: true, mentioned: outcome.mentioned };
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      const existing = await this.findByKey(authorId, clientMsgId);
      // No row under this key means the violation came from another constraint: not a retry.
      if (existing === null) {
        throw error;
      }
      return { row: existing, created: false };
    }
  }

  /** A `mentions` row per target of `row`, which carries the channel and `seq` they copy. */
  private async insertMentions(
    tx: Prisma.TransactionClient,
    row: MessageRow,
    targets: readonly MentionTarget[],
  ): Promise<void> {
    if (targets.length === 0) return;
    await tx.mention.createMany({
      data: targets.map(({ userId, kind }) => ({
        messageId: row.id,
        userId,
        channelId: row.channelId,
        seq: row.seq,
        kind,
      })),
    });
  }

  /**
   * Brings an edited message's `mentions` rows to `targets` (UL-235): deletes the rows of people
   * no longer mentioned, inserts rows for new ones and updates a changed `kind`. Returns the new
   * ones only, the people the edit newly mentions.
   */
  private async syncMentions(
    tx: Prisma.TransactionClient,
    row: MessageRow,
    targets: readonly MentionTarget[],
  ): Promise<MentionTarget[]> {
    const existing = await tx.mention.findMany({
      where: { messageId: row.id },
      select: { userId: true, kind: true },
    });
    const before = new Map(existing.map(({ userId, kind }) => [userId, kind]));
    const after = new Set(targets.map(({ userId }) => userId));
    const removed = existing.filter(({ userId }) => !after.has(userId)).map(({ userId }) => userId);
    if (removed.length > 0) {
      await tx.mention.deleteMany({ where: { messageId: row.id, userId: { in: removed } } });
    }
    const added = targets.filter(({ userId }) => !before.has(userId));
    await this.insertMentions(tx, row, added);
    for (const { userId, kind } of targets) {
      const was = before.get(userId);
      if (was !== undefined && was !== kind) {
        await tx.mention.update({
          where: { messageId_userId: { messageId: row.id, userId } },
          data: { kind },
        });
      }
    }
    return added;
  }

  /**
   * Reads every access fact needed for a send while holding rows stable. The channel is locked
   * first because the sequence UPDATE would lock it anyway; taking that lock before the membership
   * locks means concurrent sends serialize at one point instead of interleaving their lock order.
   */
  private async readSendFacts(
    tx: Prisma.TransactionClient,
    channelId: string,
    authorId: string,
  ): Promise<MessageSendFacts | null> {
    const channels = await tx.$queryRaw<LockedChannelRow[]>`
      SELECT id, type, workspace_id, project_id, archived_at
      FROM channels
      WHERE id = ${channelId}::uuid
      FOR UPDATE`;
    const channel = channels[0];
    if (channel === undefined) return null;

    const users = await tx.$queryRaw<LockedUserRow[]>`
      SELECT deactivated_at
      FROM users
      WHERE id = ${authorId}::uuid
      FOR SHARE`;
    const user = users[0];
    if (user?.deactivated_at !== null) {
      return {
        channel: {
          id: channel.id,
          type: channel.type,
          workspaceId: channel.workspace_id,
          projectId: channel.project_id,
          archivedAt: channel.archived_at,
        },
        workspaceRole: null,
        projectRole: null,
        channelRole: null,
      };
    }

    const directMessageMembers =
      channel.type === 'DM'
        ? Prisma.sql`OR EXISTS (
            SELECT 1 FROM channel_members cm
            WHERE cm.channel_id = ${channel.id}::uuid AND cm.user_id = wm.user_id
          )`
        : Prisma.empty;
    // Match workspace removal's lock order. Lock both DM memberships before inspecting the peer.
    const workspaceRows = await tx.$queryRaw<WorkspaceRoleRow[]>`
      SELECT wm.user_id, wm.role
      FROM workspace_members wm
      WHERE wm.workspace_id = ${channel.workspace_id}::uuid
        AND (wm.user_id = ${authorId}::uuid ${directMessageMembers})
      ORDER BY wm.user_id
      FOR SHARE OF wm`;
    const workspaceRole =
      workspaceRows.find(({ user_id }) => user_id === authorId.toLowerCase())?.role ?? null;

    let projectRole: ProjectRole | null = null;
    if (workspaceRole !== null && channel.project_id !== null) {
      const projectRows = await tx.$queryRaw<ProjectRoleRow[]>`
        SELECT pm.role
        FROM project_members pm
        JOIN projects p ON p.id = pm.project_id
        WHERE pm.user_id = ${authorId}::uuid
          AND pm.project_id = ${channel.project_id}::uuid
          AND p.workspace_id = ${channel.workspace_id}::uuid
        FOR SHARE OF pm`;
      projectRole = projectRows[0]?.role ?? null;
    }

    let channelRole: ChannelRole | null = null;
    if (workspaceRole !== null && channel.type !== 'PUBLIC') {
      const channelRows = await tx.$queryRaw<ChannelRoleRow[]>`
        SELECT role
        FROM channel_members
        WHERE user_id = ${authorId}::uuid AND channel_id = ${channel.id}::uuid
        FOR SHARE`;
      channelRole = channelRows[0]?.role ?? null;
    }

    let directMessagePeerActive: boolean | undefined;
    if (channel.type === 'DM' && channelRole !== null) {
      const peers = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT cm.user_id FROM channel_members cm
        JOIN users u ON u.id = cm.user_id AND u.deactivated_at IS NULL
        WHERE cm.channel_id = ${channel.id}::uuid AND cm.user_id <> ${authorId}::uuid
        FOR SHARE OF cm, u`;
      directMessagePeerActive =
        peers.filter((peer) => workspaceRows.some(({ user_id }) => user_id === peer.user_id))
          .length === 1;
    }

    return {
      channel: {
        id: channel.id,
        type: channel.type,
        workspaceId: channel.workspace_id,
        projectId: channel.project_id,
        archivedAt: channel.archived_at,
      },
      workspaceRole,
      projectRole,
      channelRole,
      directMessagePeerActive,
    };
  }

  /**
   * Conditionally updates a message inside a transaction. Access facts are re-read under row locks
   * before the UPDATE, so removing the author from the workspace/project/channel or archiving the
   * channel cannot slip between the controller-time check and the write.
   *
   * The UPDATE matches `id`, `channelId`, `authorId` and `version` at once, so the operation is
   * atomic: a concurrent edit cannot slip between the read and the write. The matching row is locked
   * until the transaction commits, and the updated row is read in the same transaction so the
   * returned version is canonical.
   *
   * A caller who can no longer read the channel gets `not_found`, the same answer as for a missing
   * message; a readable channel that refuses writes gets `forbidden`.
   *
   * If the conditional update touches no rows, the current row is inspected only to choose the
   * right error: missing message, another author, or an outdated version. A message that exists but
   * belongs to a different channel is treated as `not_found`, so the endpoint never reveals a
   * foreign message by its UUID.
   */
  async update(
    channelId: string,
    messageId: string,
    authorId: string,
    body: string,
    version: number,
    access: UpdateMessageAccess,
    resolveMentions?: ResolveMentions,
  ): Promise<UpdateMessageRepositoryResult> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.readSendFacts(tx, channelId, authorId);
      if (facts === null || !access.canRead(facts)) {
        return 'not_found';
      }
      if (!access.canSend(facts)) {
        return 'forbidden';
      }
      const { count } = await tx.message.updateMany({
        where: {
          id: messageId,
          channelId,
          authorId: authorId.toLowerCase(),
          version,
          deletedAt: null,
        },
        data: {
          body,
          bodyText: body,
          editedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (count === 1) {
        const row = await tx.message.findUnique({ where: { id: messageId } });
        if (row === null) {
          throw new Error(`Message ${messageId} vanished after a successful conditional update`);
        }
        // Without a resolver the caller leaves mentions as they are (the service always passes one).
        if (resolveMentions === undefined) return { row, addedMentions: [] };
        const targets = await resolveMentions(tx, channelId);
        return { row, addedMentions: await this.syncMentions(tx, row, targets) };
      }
      const current = await tx.message.findUnique({ where: { id: messageId } });
      if (current?.channelId !== channelId.toLowerCase() || current.deletedAt !== null)
        return 'not_found';
      if (current.authorId !== authorId.toLowerCase()) return 'forbidden';
      return 'conflict';
    });
  }

  /**
   * Soft-deletes a message inside a transaction: the caller's own, or anyone's when the locked facts
   * let the caller moderate the channel (UL-478). Clears `body` and `bodyText`, sets `deletedAt`,
   * records the deleter in `deletedById` and increments `version`, keeping the row and `seq` intact.
   * Idempotent: deleting an already deleted message the caller could delete returns the existing
   * tombstone unchanged (its deleter is not overwritten).
   */
  async delete(
    channelId: string,
    messageId: string,
    userId: string,
    access: DeleteMessageAccess,
  ): Promise<DeleteMessageRepositoryResult> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.readSendFacts(tx, channelId, userId);
      if (facts === null || !access.canRead(facts)) {
        return 'not_found';
      }
      if (!access.canDelete(facts)) {
        return 'forbidden';
      }
      const caller = userId.toLowerCase();
      const moderator = access.canModerate(await this.withPublicChannelRole(tx, facts, userId));
      const { count } = await tx.message.updateMany({
        where: {
          id: messageId,
          channelId,
          // A moderator may delete any message of the channel; anyone else only their own.
          ...(moderator ? {} : { authorId: caller }),
          deletedAt: null,
        },
        data: {
          deletedAt: new Date(),
          deletedById: caller,
          body: '',
          bodyText: '',
          // A tombstone is a newer state than the live row: clients keep the higher version, so a
          // stale read of the live row cannot replace it (`isStaleCopy` in @app/contracts).
          version: { increment: 1 },
        },
      });
      if (count === 1) {
        const row = await tx.message.findUnique({ where: { id: messageId } });
        if (row === null) {
          throw new Error(`Message ${messageId} vanished after a successful soft delete`);
        }
        // A tombstone mentions nobody (architecture §5, UL-235): its rows go in the same
        // transaction, so a mention counter never counts a deleted message.
        await tx.mention.deleteMany({ where: { messageId } });
        return row;
      }
      const current = await tx.message.findUnique({ where: { id: messageId } });
      if (current?.channelId !== channelId.toLowerCase()) return 'not_found';
      if (!moderator && current.authorId !== caller) return 'forbidden';
      return current;
    });
  }

  /**
   * Reading a `PUBLIC` channel ignores `channel_members`, so `readSendFacts` skips it; managing it
   * does not (a channel `ADMIN` moderates it, ADR-0002 §5 and §7). Adds that role, under the same
   * row lock as the other memberships.
   */
  private async withPublicChannelRole(
    tx: Prisma.TransactionClient,
    facts: MessageSendFacts,
    userId: string,
  ): Promise<MessageSendFacts> {
    if (facts.channel.type !== 'PUBLIC' || facts.workspaceRole === null) return facts;
    const rows = await tx.$queryRaw<ChannelRoleRow[]>`
      SELECT role
      FROM channel_members
      WHERE user_id = ${userId}::uuid AND channel_id = ${facts.channel.id}::uuid
      FOR SHARE`;
    return { ...facts, channelRole: rows[0]?.role ?? null };
  }

  /** The author's message stored under this idempotency key, in any channel, or null. */
  findByKey(authorId: string, clientMsgId: string): Promise<MessageRow | null> {
    return this.prisma.message.findUnique({
      where: { authorId_clientMsgId: { authorId, clientMsgId } },
    });
  }
}
