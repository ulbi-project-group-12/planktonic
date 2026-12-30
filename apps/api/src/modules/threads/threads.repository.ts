import { Injectable } from '@nestjs/common';
import { type MessageKind, Prisma } from '../../generated/prisma/client.js';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { messagePlainText } from '../messages/message-plain-text.js';
import {
  type MessageMentions,
  type MessageRow,
  MessagesRepository,
} from '../messages/messages.repository.js';

/**
 * Outcome of an idempotent reply insert (UL-242): `created` only for the call that inserted it.
 * `'missing'`: no such channel; `'forbidden'`: the locked facts deny the send; `'root_not_found'`:
 * no message with that id in the channel; `'nested'`: the target is itself a reply.
 */
export type CreateReplyRepositoryResult =
  { row: MessageRow; created: boolean } | 'missing' | 'forbidden' | 'root_not_found' | 'nested';

type InsertReplyResult =
  { status: 'root_not_found' | 'nested' } | { status: 'created'; row: MessageRow };

type CreateReplyTxResult = { status: 'missing' | 'forbidden' } | InsertReplyResult;

export interface NewReply {
  channelId: string;
  rootId: string;
  authorId: string;
  clientMsgId: string;
  body: string;
  bodyText: string;
  kind?: MessageKind;
}

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === UNIQUE_VIOLATION;
}

/** The only place that talks to the database for thread replies (STACK §3.1). */
@Injectable()
export class ThreadsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesRepository,
    private readonly outbox: OutboxService,
  ) {}

  /** The channel message `rootId` of this channel (a root: no parent), tombstone included, or null. */
  findRoot(channelId: string, rootId: string): Promise<MessageRow | null> {
    return this.prisma.message.findFirst({ where: { id: rootId, channelId, parentId: null } });
  }

  /**
   * The first `take` replies of the thread with `threadSeq > afterThreadSeq`, oldest first. Served
   * by the `(parent_id, thread_seq)` unique index.
   */
  findReplies(rootId: string, afterThreadSeq: number, take: number): Promise<MessageRow[]> {
    return this.prisma.message.findMany({
      where: { parentId: rootId, threadSeq: { gt: afterThreadSeq } },
      orderBy: { threadSeq: 'asc' },
      take,
    });
  }

  /**
   * Inserts a reply and issues its `threadSeq` in one transaction, the way a channel send issues
   * `seq` (ADR-0003, the section on how `seq` works):
   *
   * 1. The send facts are read under row locks (`MessagesRepository.readSendFacts`): the channel row
   *    first, as in every send and edit, so replies and channel sends share one lock order.
   * 2. `UPDATE messages SET reply_count = reply_count + 1 … RETURNING` on the root locks the root
   *    row: concurrent replies queue on it, and each gets the next number, gapless. The same
   *    statement sets `last_reply_at`, so the counters and the number cannot drift apart. It is
   *    `clock_timestamp()`, read under the lock, not `now()` (the transaction's start): a reply
   *    that waited for the lock must not get an older time than the one before it.
   * 3. The reply takes `thread_seq = reply_count` and `created_at = last_reply_at`.
   *
   * A failed insert rolls the counter back. A retry with a used `(authorId, clientMsgId)` hits the
   * unique index, the whole transaction rolls back (no number spent), and the stored row is read
   * outside the aborted transaction, as in `MessagesRepository.create` (UL-126).
   *
   * `mentions` (UL-841): the people the reply names get their `mentions` rows and the
   * `mention.created` event in the same transaction, as for a channel message. So does the
   * `thread.reply.created` event that opens the thread's digest window (UL-347), and the one that has
   * the thread indexed for the AI search (UL-390).
   */
  async createReply(
    channelId: string,
    rootId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
    canSend: (facts: MessageSendFacts) => boolean,
    mentions: MessageMentions,
  ): Promise<CreateReplyRepositoryResult> {
    // Search text of the reply (UL-363), computed before the transaction like a message's.
    const bodyText = messagePlainText(body);
    try {
      const outcome = await this.prisma.$transaction(async (tx): Promise<CreateReplyTxResult> => {
        const facts = await this.messages.readSendFacts(tx, channelId, authorId);
        if (facts === null) return { status: 'missing' };
        if (!canSend(facts)) return { status: 'forbidden' };
        const inserted = await this.insertReplyIn(tx, {
          channelId,
          rootId,
          authorId,
          clientMsgId,
          body,
          bodyText,
        });
        if (inserted.status !== 'created') return inserted;
        const { workspaceId } = facts.channel;
        await this.messages.insertMentions(tx, inserted.row, workspaceId, await mentions(tx));
        await this.outbox.add(tx, 'thread.reply.created', {
          // Lower case, as Postgres prints it: the digest window is keyed by this id.
          rootMessageId: rootId.toLowerCase(),
          replyId: inserted.row.id,
        });
        // Not in `insertReplyIn`: a standup answer is no text of the thread's chunk (UL-390).
        await this.messages.queueReindex(tx, facts, inserted.row);
        return inserted;
      });
      if (outcome.status === 'created') return { row: outcome.row, created: true };
      return outcome.status;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await this.messages.findByKey(authorId, clientMsgId);
      // No row under this key means the violation came from another constraint: not a retry.
      if (existing === null) throw error;
      return { row: existing, created: false };
    }
  }

  /**
   * The insert of `createReply`, inside a transaction of the caller (UL-373: a standup answer is
   * a reply too). The caller has locked the channel and checked the send with `readSendFacts`. It
   * mentions nobody and opens no digest by itself: a standup answer must not (UL-373).
   */
  async insertReplyIn(tx: Prisma.TransactionClient, reply: NewReply): Promise<InsertReplyResult> {
    const { channelId, rootId } = reply;
    const roots = await tx.$queryRaw<{ reply_count: number; last_reply_at: Date }[]>`
      UPDATE messages
      SET reply_count = reply_count + 1, last_reply_at = clock_timestamp()
      WHERE id = ${rootId}::uuid AND channel_id = ${channelId}::uuid AND parent_id IS NULL
      RETURNING reply_count, last_reply_at`;
    const root = roots[0];
    if (root === undefined) {
      // Not a root of this channel: either a reply (threads are one level deep) or nothing.
      const target = await tx.message.findFirst({
        where: { id: rootId, channelId },
        select: { parentId: true },
      });
      return { status: target === null ? 'root_not_found' : 'nested' };
    }
    const row = await tx.message.create({
      data: {
        channelId,
        authorId: reply.authorId,
        clientMsgId: reply.clientMsgId,
        body: reply.body,
        bodyText: reply.bodyText,
        kind: reply.kind,
        parentId: rootId,
        threadSeq: root.reply_count,
        createdAt: root.last_reply_at,
      },
    });
    return { status: 'created', row };
  }
}
