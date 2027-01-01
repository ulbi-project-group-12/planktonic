import { Injectable } from '@nestjs/common';
import { mentionsHere } from '@app/contracts';
import {
  type ChannelRole,
  type ChannelType,
  type MentionKind,
  type MessageKind,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { removeMessageFromIndex } from '../ai/index/ai-chunk.repository.js';
import { removeFromStandupSummaries } from '../standups/standup-summary-removal.repository.js';
import { markOwnMessageRead } from '../read-state/read-state.repository.js';
import {
  PULL_REQUEST_SUMMARY,
  type PullRequestSummaryRow,
} from '../github/pull-requests/pull-request-message.js';
import { messagePlainText } from './message-plain-text.js';
import { SCHEDULE_ALREADY_SENT } from './scheduled-key.js';

export interface MessageRow {
  id: string;
  /** Null for a thread reply (UL-242): replies take no channel `seq`. */
  seq: bigint | null;
  channelId: string;
  authorId: string;
  clientMsgId: string;
  body: string;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  deletedById: string | null;
  version: number;
  /** Thread fields (UL-242): `parentId`/`threadSeq` on a reply, `replyCount`/`lastReplyAt` on a root. */
  parentId: string | null;
  threadSeq: number | null;
  replyCount: number;
  lastReplyAt: Date | null;
  kind: MessageKind;
  forwardedFromId: string | null;
  forwardedChannelId: string | null;
  forwardedBody: string | null;
  forwardedCreatedAt: Date | null;
}

/** The newest distinct repliers of one thread root, newest first (UL-242). */
export interface RecentRepliersRow {
  parent_id: string;
  author_id: string;
}

/** The snapshot a forwarded copy stores (UL-200). */
export interface ForwardSnapshot {
  fromId: string;
  channelId: string;
  body: string;
  createdAt: Date;
}

/**
 * Outcome of an idempotent insert (UL-126). `created` is true only for the call that inserted the
 * row; a retry with the same `(authorId, clientMsgId)` gets the stored row and `created: false`.
 */
export interface CreateMessageRowResult {
  row: MessageRow;
  created: boolean;
  /** Who got a `mentions` row in this insert (UL-234); empty or absent for a retry. */
  mentions?: MentionTarget[];
  /** This insert settled the author's scheduled message of the same key (UL-1051). */
  settledSchedule?: boolean;
}

/** The message a set of mentions belongs to (UL-234, UL-341). */
interface MentionedMessage {
  id: string;
  channelId: string;
  /** Null for a thread reply (UL-841): its mentions never count in the channel's badge. */
  seq: bigint | null;
  authorId: string;
  parentId: string | null;
}

/** One person a message mentions, and how (UL-234, UL-235). */
export interface MentionTarget {
  userId: string;
  kind: MentionKind;
}

/**
 * Who a message body mentions (UL-234, UL-235), decided inside the write transaction with its
 * client: everyone it names or, for `<!here>`, every reader of the channel, who may read the channel
 * then, never the author. The service owns the rule; the repository only writes its answer.
 */
export type MessageMentions = (tx: Prisma.TransactionClient) => Promise<MentionTarget[]>;

/**
 * A successful edit (UL-235): the stored row and, when the edit re-synced the mentions, the people
 * the new text mentions for the first time, the only ones `mention:new` goes to.
 */
export type UpdatedMessageRow = MessageRow & { newMentions?: MentionTarget[] };

export type CreateMessageRepositoryResult =
  CreateMessageRowResult | 'forbidden' | 'attachment_invalid' | null;

/** A file attached to a message, as the feed shows it (UL-263). */
export interface MessageAttachmentRow {
  messageId: string;
  fileId: string;
  name: string;
  mime: string;
  size: number;
  status: 'PENDING' | 'READY' | 'REJECTED';
  width: number | null;
  height: number | null;
}

interface LockedFileRow {
  id: string;
  channel_id: string;
  uploader_id: string;
  status: 'PENDING' | 'READY' | 'REJECTED';
  /** `complete` accepted it: for an image still PENDING, its previews are on the way (UL-266). */
  completed: boolean;
  attached: boolean;
}

export type UpdateMessageRepositoryResult =
  UpdatedMessageRow | 'not_found' | 'forbidden' | 'conflict';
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
  | { status: 'attachment_invalid' }
  | { status: 'created'; row: MessageRow; mentions: MentionTarget[]; settledSchedule: boolean };

/** The only place that talks to the database for messages (STACK §3.1). */
@Injectable()
export class MessagesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Newest `take` messages of the channel, oldest first. The caller asks for one more row than it
   * returns to learn whether older ones exist without a second query.
   */
  async findLatest(channelId: string, take: number): Promise<MessageRow[]> {
    const rows = await this.prisma.message.findMany({
      // Thread replies have no `seq` (UL-242) and would sort first in a descending read: the
      // condition keeps them out and matches the partial `(channel_id, seq)` index.
      where: { channelId, seq: { not: null } },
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
   * two concurrent requests both miss it, and the index decides between them. With files the retry
   * stops earlier, at files the first request has already attached, so a refused file is answered
   * only after one more lookup by the key (UL-881).
   *
   * The access facts are read again inside the transaction under row locks before `canSend` is
   * evaluated, so removing the author from the workspace, project, or channel cannot slip between
   * the controller-time check and the insert. Returns null when the channel does not exist and
   * `'forbidden'` when the locked facts deny the send.
   *
   * `mentions` (UL-234, UL-235): a `mentions` row for each person it resolves to, in the same
   * transaction, so a message never commits without its mentions or the other way round. The event
   * that puts the message into the AI search index (UL-388) commits with it as well.
   */
  async create(
    channelId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
    canSend: (facts: MessageSendFacts) => boolean,
    mentions?: MessageMentions,
    forward?: ForwardSnapshot,
    attachmentIds: readonly string[] = [],
  ): Promise<CreateMessageRepositoryResult> {
    const earlier = await this.findByKey(authorId, clientMsgId);
    if (earlier !== null) {
      return { row: earlier, created: false };
    }
    // Projected before the transaction: the channel row lock below should not wait on text work.
    const bodyText = messagePlainText(body);
    try {
      const outcome = await this.prisma.$transaction(async (tx): Promise<CreateTxResult> => {
        const facts = await this.readSendFacts(tx, channelId, authorId);
        if (facts === null) {
          return { status: 'missing' };
        }
        if (!canSend(facts)) {
          return { status: 'forbidden' };
        }
        if (!(await this.attachable(tx, attachmentIds, channelId, authorId))) {
          return { status: 'attachment_invalid' };
        }
        // The channel row is locked in `readSendFacts` and `canSend` has seen it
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
          data: {
            channelId,
            authorId,
            clientMsgId,
            body,
            bodyText,
            seq,
            ...(forward && {
              forwardedFromId: forward.fromId,
              forwardedChannelId: forward.channelId,
              forwardedBody: forward.body,
              forwardedCreatedAt: forward.createdAt,
            }),
          },
        });
        if (attachmentIds.length > 0) {
          await tx.attachment.createMany({
            data: attachmentIds.map((fileId) => ({ fileId, messageId: row.id })),
          });
        }
        // A person's own message is never unread to them, but sending it must not skip
        // a foreign unread message before it (UL-229, UL-787).
        await markOwnMessageRead(tx, authorId, channelId, seq);
        const targets = mentions === undefined ? [] : await mentions(tx);
        await this.insertMentions(
          tx,
          { id: row.id, channelId: row.channelId, seq, authorId, parentId: row.parentId },
          facts.channel.workspaceId,
          targets,
        );
        await this.queueReindex(tx, facts, row);
        // Last: the scheduled sender's own row is marked by its `mentions` callback above.
        const settledSchedule = await this.settleSchedule(tx, row);
        return { status: 'created', row, mentions: targets, settledSchedule };
      });
      if (outcome.status === 'missing') return null;
      if (outcome.status === 'forbidden') return 'forbidden';
      if (outcome.status === 'attachment_invalid') {
        // The files may be taken by the first copy of this very send (UL-881), which committed while
        // this one waited for the channel row. A copy still open cannot be missed here: it holds
        // that row, so this transaction would not have read the files yet.
        const stored = await this.findByKey(authorId, clientMsgId);
        return stored === null ? 'attachment_invalid' : { row: stored, created: false };
      }
      return {
        row: outcome.row,
        created: true,
        mentions: outcome.mentions,
        settledSchedule: outcome.settledSchedule,
      };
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

  /**
   * Whether every file may go with a new message (UL-263): it exists, the author uploaded it into
   * this channel, it is READY, or an image `complete` accepted whose previews the worker is still
   * making (PENDING with `completed_at`, UL-268: the feed shows a placeholder until `file:ready`),
   * and it has no owner yet. The file rows are locked `FOR UPDATE`, so
   * two sends racing for one file serialize here and the second sees the first one's attachment;
   * the `attachments` primary key is the last guard.
   */
  private async attachable(
    tx: Prisma.TransactionClient,
    fileIds: readonly string[],
    channelId: string,
    authorId: string,
  ): Promise<boolean> {
    if (fileIds.length === 0) return true;
    const unique = [...new Set(fileIds.map((id) => id.toLowerCase()))];
    if (unique.length !== fileIds.length) return false;
    const rows = await tx.$queryRaw<LockedFileRow[]>`
      SELECT f.id::text AS id, f.channel_id::text AS channel_id, f.uploader_id::text AS uploader_id,
             f.status, f.completed_at IS NOT NULL AS completed,
             EXISTS (SELECT 1 FROM attachments a WHERE a.file_id = f.id) AS attached
      FROM files f
      WHERE f.id = ANY(${unique}::uuid[])
      ORDER BY f.id
      FOR UPDATE OF f`;
    return (
      rows.length === unique.length &&
      rows.every(
        (file) =>
          file.channel_id === channelId.toLowerCase() &&
          file.uploader_id === authorId.toLowerCase() &&
          (file.status === 'READY' || (file.status === 'PENDING' && file.completed)) &&
          !file.attached,
      )
    );
  }

  /** The attachments of the given messages, in the order they were attached (UL-263). */
  async findAttachments(messageIds: readonly string[]): Promise<MessageAttachmentRow[]> {
    if (messageIds.length === 0) return [];
    const rows = await this.prisma.attachment.findMany({
      where: { messageId: { in: [...messageIds] } },
      orderBy: [{ createdAt: 'asc' }, { fileId: 'asc' }],
      select: {
        messageId: true,
        fileId: true,
        file: {
          select: { name: true, mime: true, size: true, status: true, width: true, height: true },
        },
      },
    });
    return rows.flatMap(({ messageId, fileId, file }) =>
      messageId === null ? [] : [{ messageId, fileId, ...file }],
    );
  }

  /**
   * The pull requests the given messages are about (UL-330), by message id. Only where the message
   * is still in the notification channel: the readers of a former one may not see the repository.
   * Not an access check: whether this reader sees `projectRepoId` is for `canSeeRepo` to say.
   */
  async findPullRequests(
    messageIds: readonly string[],
  ): Promise<Map<string, PullRequestSummaryRow & { projectRepoId: string }>> {
    const rows = await this.prisma.pullRequestMessage.findMany({
      where: { messageId: { in: [...messageIds] } },
      select: {
        message: { select: { id: true, channelId: true } },
        pullRequest: {
          select: {
            ...PULL_REQUEST_SUMMARY,
            projectRepoId: true,
            projectRepo: { select: { notifyChannelId: true } },
          },
        },
      },
    });
    return new Map(
      rows.flatMap(({ message, pullRequest: { projectRepo, ...row } }) =>
        message.channelId === projectRepo.notifyChannelId ? [[message.id, row] as const] : [],
      ),
    );
  }

  /**
   * Reads every access fact needed for a send while holding rows stable. The channel is locked
   * first because the sequence UPDATE would lock it anyway; taking that lock before the membership
   * locks means concurrent sends serialize at one point instead of interleaving their lock order.
   * Public for the thread reply transaction (UL-242), which takes the same locks in the same order.
   *
   * The channel lock is `FOR NO KEY UPDATE`, never `FOR UPDATE` (UL-895): sends, archiving and
   * membership changes still exclude each other, but the foreign key check of a row that names the
   * channel (`FOR KEY SHARE`) passes. Such an insert may already hold a row this transaction is
   * about to write, a first read mark or a pinned message, and waiting for each other is a deadlock.
   */
  async readSendFacts(
    tx: Prisma.TransactionClient,
    channelId: string,
    authorId: string,
  ): Promise<MessageSendFacts | null> {
    const channels = await tx.$queryRaw<LockedChannelRow[]>`
      SELECT id, type, workspace_id, project_id, archived_at
      FROM channels
      WHERE id = ${channelId}::uuid
      FOR NO KEY UPDATE`;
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
   * right error: missing message, another author, or an outdated version. A pull request message
   * (UL-330) is `forbidden` to everybody: its author is a stand-in. A message that exists but
   * belongs to a different channel is treated as `not_found`, so the endpoint never reveals a
   * foreign message by its UUID.
   *
   * `mentions` (UL-235; replies too, UL-841, but never a standup answer): the edit re-syncs the message's `mentions` rows to
   * the new text in the same transaction (rows nobody is mentioned by any more go, new ones come,
   * a changed kind is updated) and returns the newly mentioned as `newMentions`. If the text
   * before the edit already said `<!here>`, the edit adds no `HERE` rows (as Zulip does with its
   * wildcard flags): `<!here>` was announced to the readers of that moment, and someone who joined
   * the channel since must not be pinged, or get an unread mention, for an old message.
   */
  async update(
    channelId: string,
    messageId: string,
    authorId: string,
    body: string,
    version: number,
    access: UpdateMessageAccess,
    parentId: string | null = null,
    mentions?: MessageMentions,
  ): Promise<UpdateMessageRepositoryResult> {
    // Projected before the transaction, as on send: not under the channel row lock.
    const bodyText = messagePlainText(body);
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.readSendFacts(tx, channelId, authorId);
      if (facts === null || !access.canRead(facts)) {
        return 'not_found';
      }
      if (!access.canSend(facts)) {
        return 'forbidden';
      }
      // The text before the edit (UL-235), read under the row lock the UPDATE below would take
      // anyway, so no concurrent edit can change it in between.
      const [before] = await tx.$queryRaw<{ body: string; body_text: string }[]>`
        SELECT body, body_text FROM messages WHERE id = ${messageId}::uuid FOR NO KEY UPDATE`;
      const hadHere = mentions !== undefined && mentionsHere(before?.body ?? '');
      const { count } = await tx.message.updateMany({
        where: {
          id: messageId,
          channelId,
          // The channel routes edit channel messages only (`parentId` null); the thread routes
          // edit replies of their root only (UL-242). Anything else is not found.
          parentId,
          authorId: authorId.toLowerCase(),
          version,
          deletedAt: null,
          kind: { not: 'GITHUB' },
        },
        data: {
          body,
          // The search vector is generated from `body_text`, so it follows the edit in this UPDATE.
          bodyText,
          editedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (count === 1) {
        const row = await tx.message.findUnique({ where: { id: messageId } });
        if (row === null) {
          throw new Error(`Message ${messageId} vanished after a successful conditional update`);
        }
        // What was edited out leaves the AI search index now, as with a deletion (UL-389): the job
        // may be a day late, or end without a new vector. The same text keeps its rows.
        if (before?.body_text !== bodyText) await removeMessageFromIndex(tx, messageId);
        await this.queueReindex(tx, facts, row);
        // A standup answer is a reply that mentions nobody (UL-373), however it is edited.
        const isStandupAnswer = row.kind === 'STANDUP' && row.parentId !== null;
        // And out of the day's summary (UL-407), whatever changed: that one compares versions.
        if (isStandupAnswer) await removeFromStandupSummaries(tx, messageId);
        // Edited in the thread: its chunk, taken out above, is built from the new text (UL-392).
        if (isStandupAnswer && before?.body_text !== bodyText) {
          await this.outbox.add(tx, 'ai.index.standup_answer', { messageId: row.id });
        }
        if (mentions === undefined || isStandupAnswer) return row;
        const { id, channelId: channel, seq, authorId: author, parentId: parent } = row;
        const newMentions = await this.syncMentions(
          tx,
          { id, channelId: channel, seq, authorId: author, parentId: parent },
          facts.channel.workspaceId,
          mentions,
          hadHere,
        );
        return { ...row, newMentions };
      }
      const current = await tx.message.findUnique({ where: { id: messageId } });
      if (
        current?.channelId !== channelId.toLowerCase() ||
        current.parentId !== (parentId?.toLowerCase() ?? null) ||
        current.deletedAt !== null
      )
        return 'not_found';
      if (current.authorId !== authorId.toLowerCase() || current.kind === 'GITHUB') {
        return 'forbidden';
      }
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
    parentId: string | null = null,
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
          // Channel routes: channel messages only; thread routes: replies of their root (UL-242).
          parentId,
          // A moderator may delete any message of the channel; anyone else only their own.
          ...(moderator ? {} : { authorId: caller }),
          deletedAt: null,
        },
        data: {
          deletedAt: new Date(),
          deletedById: caller,
          body: '',
          bodyText: '',
          // A forwarded copy's snapshot is text too: the tombstone keeps none of it (UL-200).
          forwardedBody: null,
          // A tombstone is a newer state than the live row: clients keep the higher version, so a
          // stale read of the live row cannot replace it (`isStaleCopy` in @app/contracts).
          version: { increment: 1 },
        },
      });
      if (count === 1) {
        // A deleted message leaves the channel's pins with it (UL-248), in the same transaction,
        // and its mentions (UL-235): the mention counter stops counting a text nobody can read.
        await tx.pin.deleteMany({ where: { messageId } });
        await tx.mention.deleteMany({ where: { messageId } });
        // And the standup answer behind it (UL-373): it holds the same text (ADR-0003).
        await tx.standupAnswer.deleteMany({ where: { messageId } });
        // And its text in the AI search index (UL-389): not through the queue, a late worker would
        // still find it. The jobs below only build the rest of its windows and its thread again.
        await removeMessageFromIndex(tx, messageId);
        const row = await tx.message.findUnique({ where: { id: messageId } });
        if (row === null) {
          throw new Error(`Message ${messageId} vanished after a successful soft delete`);
        }
        // And out of the summary of its standup day (UL-407).
        if (row.kind === 'STANDUP' && row.parentId !== null) {
          await removeFromStandupSummaries(tx, messageId);
        }
        await this.queueReindex(tx, facts, row);
        return row;
      }
      const current = await tx.message.findUnique({ where: { id: messageId } });
      if (
        current?.channelId !== channelId.toLowerCase() ||
        current.parentId !== (parentId?.toLowerCase() ?? null)
      )
        return 'not_found';
      if (!moderator && current.authorId !== caller) return 'forbidden';
      return current;
    });
  }

  /**
   * Has the worker build again what the AI search index makes from a new (UL-388) or changed (UL-389)
   * message: the windows of a channel message, the thread of a reply (UL-390), and both for the root
   * of a thread. Only what the index holds: no direct or group conversation, and in a thread only what
   * a person wrote, so a standup answer changes nothing here: it has an event of its own (UL-392).
   * Public for the thread reply transaction.
   */
  async queueReindex(
    tx: Prisma.TransactionClient,
    { channel }: MessageSendFacts,
    {
      id,
      seq,
      kind,
      parentId,
      threadSeq,
      replyCount,
    }: Pick<MessageRow, 'id' | 'seq' | 'kind' | 'parentId' | 'threadSeq' | 'replyCount'>,
  ): Promise<void> {
    if (channel.type !== 'PUBLIC' && channel.type !== 'PRIVATE') return;
    const channelId = channel.id;
    if (seq !== null)
      await this.outbox.add(tx, 'ai.index.windows', { channelId, seq: String(seq) });
    const rootId = parentId ?? (replyCount > 0 ? id : null);
    if (rootId === null || kind !== 'USER') return;
    // The root is in the blocks that begin with reply 1.
    const place = String(threadSeq ?? 1);
    await this.outbox.add(tx, 'ai.index.thread', { channelId, rootId, threadSeq: place });
  }

  /**
   * One `mentions` row per target (UL-234), in the message's transaction, and one `mention.created`
   * outbox event for all of them (UL-341): the worker turns it into a notification per person, so
   * a mention that commits is never left without one, and a rolled-back send leaves neither.
   * Public for the thread reply transaction (UL-841).
   */
  async insertMentions(
    tx: Prisma.TransactionClient,
    message: MentionedMessage,
    workspaceId: string,
    targets: readonly MentionTarget[],
  ): Promise<void> {
    if (targets.length === 0) return;
    const { id: messageId, channelId, seq, authorId, parentId } = message;
    await tx.mention.createMany({
      data: targets.map(({ userId, kind }) => ({ userId, messageId, channelId, seq, kind })),
    });
    await this.outbox.add(tx, 'mention.created', {
      messageId,
      channelId,
      workspaceId,
      parentId,
      authorId,
      recipients: targets.map(({ userId, kind }) => ({ userId, kind })),
    });
  }

  /**
   * Re-syncs an edited message's `mentions` rows to what its new text mentions (UL-235), in the
   * edit's transaction: the set it had against the set it has now. Rows of people no longer
   * mentioned are deleted, the newly mentioned get rows, and a person whose kind changed (named
   * now, only `<!here>` before, or the other way round) keeps the row with the new kind. Returns the
   * newly mentioned only: someone mentioned before and still mentioned is not told again.
   *
   * `hadHere`: the text before the edit said `<!here>` already, so only named (`USER`) people can
   * be new; a reader without a row (joined since the send) gets none for it.
   */
  private async syncMentions(
    tx: Prisma.TransactionClient,
    message: MentionedMessage,
    workspaceId: string,
    mentions: MessageMentions,
    hadHere: boolean,
  ): Promise<MentionTarget[]> {
    const messageId = message.id;
    const wanted = await mentions(tx);
    const had = new Map(
      (
        await tx.mention.findMany({ where: { messageId }, select: { userId: true, kind: true } })
      ).map(({ userId, kind }) => [userId, kind]),
    );
    const wantedIds = new Set(wanted.map(({ userId }) => userId));
    const gone = [...had.keys()].filter((userId) => !wantedIds.has(userId));
    if (gone.length > 0) {
      await tx.mention.deleteMany({ where: { messageId, userId: { in: gone } } });
    }
    for (const kind of new Set(wanted.map((target) => target.kind))) {
      const changed = wanted
        .filter((target) => target.kind === kind && had.has(target.userId))
        .filter((target) => had.get(target.userId) !== kind)
        .map(({ userId }) => userId);
      if (changed.length > 0) {
        await tx.mention.updateMany({
          where: { messageId, userId: { in: changed } },
          data: { kind },
        });
      }
    }
    const added = wanted.filter(
      ({ userId, kind }) => !had.has(userId) && !(hadHere && kind === 'HERE'),
    );
    await this.insertMentions(tx, message, workspaceId, added);
    return added;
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

  /**
   * The newest distinct authors of live replies under each root, newest first, at most `limit` per
   * root (UL-242, ADR-0003 decision 9: a query by `parent_id`, no denormalized array). One query for
   * a whole page of roots, served by the `(parent_id, thread_seq)` index.
   */
  findRecentRepliers(rootIds: readonly string[], limit: number): Promise<RecentRepliersRow[]> {
    if (rootIds.length === 0) return Promise.resolve([]);
    return this.prisma.$queryRaw<RecentRepliersRow[]>`
      SELECT parent_id::text AS parent_id, author_id::text AS author_id
      FROM (
        SELECT parent_id, author_id,
          row_number() OVER (PARTITION BY parent_id ORDER BY max(thread_seq) DESC) AS rank
        FROM messages
        WHERE parent_id = ANY(${rootIds}::uuid[]) AND deleted_at IS NULL
        GROUP BY parent_id, author_id
      ) AS repliers
      WHERE rank <= ${limit}
      ORDER BY parent_id, rank`;
  }

  /**
   * An ordinary message has just taken the key of the author's scheduled one (UL-1051): that one can
   * never go out under it, so it is settled now, while the message still has the text it was sent
   * with. The same text is sent; a text edited meanwhile fails with a reason, and stays with its
   * author. An edit that races with this waits for the row, or this waits for it and compares the
   * new text. Returns whether there was one, for the author's list to be read again.
   */
  private async settleSchedule(
    tx: Prisma.TransactionClient,
    message: MessageRow,
  ): Promise<boolean> {
    // A forward is another message, whatever its note says: no scheduled text equals null.
    const sentText = message.forwardedFromId === null ? message.body : null;
    const isSent = Prisma.sql`body = ${sentText}::text`;
    const settled = await tx.$executeRaw`
      UPDATE scheduled_messages
      SET status = (CASE WHEN ${isSent} THEN 'SENT' ELSE 'FAILED' END)::scheduled_message_status,
          message_id = CASE WHEN ${isSent} THEN ${message.id}::uuid END,
          failure_code = CASE WHEN ${isSent} THEN NULL ELSE ${SCHEDULE_ALREADY_SENT}::text END,
          updated_at = now()
      WHERE author_id = ${message.authorId}::uuid
        AND client_msg_id = ${message.clientMsgId}::uuid
        AND channel_id = ${message.channelId}::uuid
        AND status <> 'SENT'`;
    return settled > 0;
  }

  /**
   * The text this message went out with, if it was scheduled (UL-1051): a sent scheduled message
   * never changes, so it tells also after the message was edited or deleted. Null for any other.
   */
  async findScheduledText({ authorId, clientMsgId, id }: MessageRow): Promise<string | null> {
    const scheduled = await this.prisma.scheduledMessage.findUnique({
      where: { authorId_clientMsgId: { authorId, clientMsgId }, status: 'SENT', messageId: id },
      select: { body: true },
    });
    return scheduled?.body ?? null;
  }

  /** The author's message stored under this idempotency key, in any channel, or null. */
  findByKey(authorId: string, clientMsgId: string): Promise<MessageRow | null> {
    return this.prisma.message.findUnique({
      where: { authorId_clientMsgId: { authorId, clientMsgId } },
    });
  }

  /**
   * One channel message, tombstones included (UL-200: the forward source). A thread reply is not
   * one: the channel routes see roots only (UL-242), and its link would have no `seq` to open at.
   */
  findInChannel(channelId: string, messageId: string): Promise<MessageRow | null> {
    return this.prisma.message.findFirst({ where: { id: messageId, channelId, parentId: null } });
  }

  /** The type of a channel, or null when it no longer exists. */
  findChannelScope(
    channelId: string,
  ): Promise<{ type: ChannelType; projectId: string | null } | null> {
    return this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { type: true, projectId: true },
    });
  }
}
