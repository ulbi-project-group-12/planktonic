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

/** Job names of the `notify.digest` queue: the outbox event, and the end of a window. */
export const THREAD_REPLY_JOB = 'reply';
export const THREAD_DIGEST_JOB = 'digest';

/** The delayed job of one window, keyed by the reply that opened it. */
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
 * window by other people that they have not seen and were not mentioned in. `replies` is in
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

export function threadGroupKey(rootMessageId: string): string {
  return `thread:${rootMessageId}`;
}
