import { Injectable } from '@nestjs/common';
import { ThreadRepliesNotificationPayload } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type DigestRecipient,
  type DigestReply,
  MENTION_DELIVERY_MS,
  THREAD_DIGEST_LOOK_BACK_MS,
  threadGroupKey,
} from './thread-digest.js';

export interface DigestThread {
  channelId: string;
  workspaceId: string;
  /** Replies of the window and the hour before it that still exist, in `threadSeq` order. */
  replies: DigestReply[];
  /** The root's author and everyone who ever replied, by the `threadSeq` of their last reply or 0. */
  participants: ReadonlyMap<string, number>;
}

/** A reply people post by hand; a standup answer (UL-373) is not one. */
const BY_HAND = { kind: 'USER' } as const;

/** The inserts of one digest take milliseconds each; waiting for another digest counts too. */
const DIGEST_TRANSACTION_TIMEOUT_MS = 15_000;

/** What the thread digest reads (UL-347), at the moment its window closes. */
@Injectable()
export class ThreadDigestRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `work` in one transaction, one digest of a thread at a time: two jobs that read the same
   * cursor would leave out the later replies or tell some twice. The lock is an advisory one, so
   * sending a reply never waits for it; whatever `work` reads after it sees the earlier digest.
   */
  async withThreadLock<T>(
    rootId: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`thread_digest:${rootId}`}))`;
        return work(tx);
      },
      { timeout: DIGEST_TRANSACTION_TIMEOUT_MS },
    );
  }

  /**
   * The thread from `THREAD_DIGEST_LOOK_BACK_MS` before the reply that opened the window on; null
   * when the thread is gone.
   */
  async readThread(
    tx: Prisma.TransactionClient,
    rootId: string,
    firstReplyId: string,
  ): Promise<DigestThread | null> {
    const root = await tx.message.findUnique({
      where: { id: rootId },
      select: { authorId: true, channelId: true, channel: { select: { workspaceId: true } } },
    });
    // Deleted or not: the tombstone keeps its time.
    const first = await tx.message.findFirst({
      where: { id: firstReplyId, parentId: rootId },
      select: { createdAt: true },
    });
    if (root === null || first === null) return null;
    const since = new Date(first.createdAt.getTime() - THREAD_DIGEST_LOOK_BACK_MS);
    const replies = await tx.message.findMany({
      where: { parentId: rootId, createdAt: { gte: since }, deletedAt: null, ...BY_HAND },
      orderBy: { threadSeq: 'asc' },
      select: { id: true, authorId: true, threadSeq: true },
    });
    // Deleted ones too: who wrote a reply took part, and had seen the thread up to it.
    const repliers = await tx.message.groupBy({
      by: ['authorId'],
      where: { parentId: rootId, ...BY_HAND },
      _max: { threadSeq: true },
    });
    const participants = new Map([[root.authorId, 0]]);
    for (const { authorId, _max } of repliers) participants.set(authorId, _max.threadSeq ?? 0);
    return {
      channelId: root.channelId,
      workspaceId: root.channel.workspaceId,
      replies: replies.map((reply) => ({ ...reply, threadSeq: reply.threadSeq ?? 0 })),
      participants,
    };
  }

  /**
   * What each participant was told about the thread already: the replies that reached them as a
   * `mention`, and how far their last digest of this thread went. A mention whose notification was
   * never written does not count as told, unless it is so new that its job may still be running.
   */
  async recipients(
    tx: Prisma.TransactionClient,
    rootId: string,
    thread: DigestThread,
  ): Promise<DigestRecipient[]> {
    if (thread.replies.length === 0) return [];
    const userIds = [...thread.participants.keys()];
    const replyIds = thread.replies.map(({ id }) => id);
    const mentions = await tx.mention.findMany({
      where: {
        messageId: { in: replyIds },
        userId: { in: userIds },
        createdAt: { gte: new Date(Date.now() - MENTION_DELIVERY_MS) },
      },
      select: { userId: true, messageId: true },
    });
    const notified = await tx.notification.findMany({
      where: {
        userId: { in: userIds },
        type: 'mention',
        dedupeKey: { in: replyIds.map((id) => `mention:${id}`) },
      },
      select: { userId: true, entityId: true },
    });
    const digests = await tx.notification.findMany({
      where: {
        userId: { in: userIds },
        type: 'thread_replies',
        groupKey: threadGroupKey(rootId),
      },
      orderBy: [{ userId: 'asc' }, { id: 'desc' }],
      distinct: ['userId'],
      select: { userId: true, payload: true },
    });
    const mentionedIn = new Map(userIds.map((userId) => [userId, new Set<string>()]));
    for (const { userId, messageId } of mentions) mentionedIn.get(userId)?.add(messageId);
    for (const { userId, entityId } of notified) mentionedIn.get(userId)?.add(entityId);
    const toldUpTo = new Map(
      digests.map(({ userId, payload }) => {
        const parsed = ThreadRepliesNotificationPayload.safeParse(payload);
        return [userId, parsed.success ? parsed.data.lastThreadSeq : 0];
      }),
    );
    return userIds.map((userId) => ({
      userId,
      seenThreadSeq: Math.max(thread.participants.get(userId) ?? 0, toldUpTo.get(userId) ?? 0),
      mentionedIn: mentionedIn.get(userId) ?? new Set(),
    }));
  }
}
