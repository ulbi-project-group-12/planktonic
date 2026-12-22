import { Injectable } from '@nestjs/common';
import { ThreadRepliesNotificationPayload } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type DigestRecipient,
  type DigestReply,
  THREAD_DIGEST_LOOK_BACK_MS,
  threadGroupKey,
} from './thread-digest.js';

export interface DigestThread {
  channelId: string;
  workspaceId: string;
  /** Replies of the window and the hour before it that still exist, in `threadSeq` order. */
  replies: DigestReply[];
  /** The root's author and everyone who replied, with the `threadSeq` of their last reply or 0. */
  participants: ReadonlyMap<string, number>;
}

/** A reply people post by hand and have not deleted; a standup answer (UL-373) is not one. */
const COUNTED = { kind: 'USER', deletedAt: null } as const;

/** What the thread digest reads (UL-347), at the moment its window closes. */
@Injectable()
export class ThreadDigestRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The thread from `THREAD_DIGEST_LOOK_BACK_MS` before the reply that opened the window on; null
   * when the thread is gone.
   */
  async readThread(rootId: string, firstReplyId: string): Promise<DigestThread | null> {
    const [root, first] = await Promise.all([
      this.prisma.message.findUnique({
        where: { id: rootId },
        select: { authorId: true, channelId: true, channel: { select: { workspaceId: true } } },
      }),
      // Deleted or not: the tombstone keeps its number.
      this.prisma.message.findFirst({
        where: { id: firstReplyId, parentId: rootId },
        select: { createdAt: true },
      }),
    ]);
    if (root === null || first === null) return null;
    const since = new Date(first.createdAt.getTime() - THREAD_DIGEST_LOOK_BACK_MS);
    const [replies, repliers] = await Promise.all([
      this.prisma.message.findMany({
        where: { parentId: rootId, createdAt: { gte: since }, ...COUNTED },
        orderBy: { threadSeq: 'asc' },
        select: { id: true, authorId: true, threadSeq: true },
      }),
      this.prisma.message.groupBy({
        by: ['authorId'],
        where: { parentId: rootId, ...COUNTED },
        _max: { threadSeq: true },
      }),
    ]);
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
   * What each of `userIds` was told about the thread already: the replies that mention them (now, or
   * when their `mention` was written, if an edit has dropped it since), and how far their last
   * digest of this thread went.
   */
  async recipients(
    rootId: string,
    thread: DigestThread,
    userIds: string[],
  ): Promise<DigestRecipient[]> {
    if (userIds.length === 0 || thread.replies.length === 0) return [];
    const replyIds = thread.replies.map(({ id }) => id);
    const [mentions, notified, digests] = await Promise.all([
      this.prisma.mention.findMany({
        where: { messageId: { in: replyIds }, userId: { in: userIds } },
        select: { userId: true, messageId: true },
      }),
      this.prisma.notification.findMany({
        where: {
          userId: { in: userIds },
          type: 'mention',
          dedupeKey: { in: replyIds.map((id) => `mention:${id}`) },
        },
        select: { userId: true, entityId: true },
      }),
      this.prisma.notification.findMany({
        where: {
          userId: { in: userIds },
          type: 'thread_replies',
          groupKey: threadGroupKey(rootId),
        },
        orderBy: [{ userId: 'asc' }, { id: 'desc' }],
        distinct: ['userId'],
        select: { userId: true, payload: true },
      }),
    ]);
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
