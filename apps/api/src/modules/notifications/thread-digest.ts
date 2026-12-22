import {
  THREAD_REPLIES_AUTHORS_LIMIT,
  type ThreadRepliesNotificationPayload,
} from '@app/contracts';

/** How long the first reply keeps a thread's digest window open (docs/notifications.md). */
export const THREAD_DIGEST_WINDOW_MS = 10 * 60 * 1000;

/**
 * How much later than the end of the window its job runs. A reply is left to the open window only
 * while BullMQ keeps the window's deduplication key; the job must read the thread after the key is
 * gone, or a reply dropped in between would be in no digest.
 */
export const THREAD_DIGEST_GRACE_MS = 5_000;

/**
 * How far before the reply that opened the window a digest looks. Windows can open out of order (two
 * workers, a retried event), and the job of one can be lost: the next digest of the thread then
 * brings what was missed. Nobody is told twice, `seenThreadSeq` drops what they had already.
 */
export const THREAD_DIGEST_LOOK_BACK_MS = 60 * 60 * 1000;

/**
 * How long a mention without a notification is taken to be on its way: `notify.mention` tries three
 * times within some 15 seconds. After that it has failed, and the digest tells of the reply instead.
 */
export const MENTION_DELIVERY_MS = 60_000;

/**
 * Attempts of both jobs of the queue: pauses of 5 s doubling to about 5 minutes, some 10 minutes in
 * all, so a restart of Postgres or a deploy does not cost a digest.
 */
export const THREAD_DIGEST_RETRIES = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;

/** Job names of the `notify.digest` queue: the outbox event, and the end of a window. */
export const THREAD_REPLY_JOB = 'reply';
export const THREAD_DIGEST_JOB = 'digest';

/** The delayed job of one window, named by the reply that opened it. */
export interface ThreadDigestJobData {
  rootMessageId: string;
  firstReplyId: string;
}

/** A live reply posted by hand, as the digest counts it. */
export interface DigestReply {
  id: string;
  authorId: string;
  threadSeq: number;
}

/** What the thread knows about one possible recipient. */
export interface DigestRecipient {
  userId: string;
  /** Up to which `threadSeq` they have seen the thread: their own last reply, their last digest. */
  seenThreadSeq: number;
  /** Replies that reached them as a `mention` already. */
  mentionedIn: ReadonlySet<string>;
}

export type ThreadDigest = Pick<
  ThreadRepliesNotificationPayload,
  'count' | 'firstReplyId' | 'lastReplyId' | 'lastThreadSeq' | 'authorIds'
>;

/**
 * The digest of one recipient (UL-347), or null when there is nothing to tell: the replies of the
 * digest by other people that they have not seen and were not mentioned in. `replies` is in
 * `threadSeq` order.
 */
export function digestFor(
  recipient: DigestRecipient,
  replies: readonly DigestReply[],
): ThreadDigest | null {
  const counted = replies.filter(
    ({ id, authorId, threadSeq }) =>
      authorId !== recipient.userId &&
      threadSeq > recipient.seenThreadSeq &&
      !recipient.mentionedIn.has(id),
  );
  const first = counted[0];
  const last = counted.at(-1);
  if (first === undefined || last === undefined) return null;
  const authors = new Set(counted.toReversed().map(({ authorId }) => authorId));
  return {
    count: counted.length,
    firstReplyId: first.id,
    lastReplyId: last.id,
    lastThreadSeq: last.threadSeq,
    authorIds: [...authors].slice(0, THREAD_REPLIES_AUTHORS_LIMIT),
  };
}

/**
 * The `dedupeKey` of one person's digest: the first reply it counts, not the one that opened the
 * window, which a repeated event could use for a second window and so lose its replies as duplicates.
 *
 * Still one row per digest: runs of one thread take turns (`withThreadLock`), and a run after the
 * row exists starts past its `lastThreadSeq`. It counts nothing, or only replies nobody was told of,
 * under a new key.
 */
export function threadDedupeKey(rootMessageId: string, firstCountedReplyId: string): string {
  return `${threadGroupKey(rootMessageId)}:${firstCountedReplyId}`;
}

export function threadGroupKey(rootMessageId: string): string {
  return `thread:${rootMessageId}`;
}
