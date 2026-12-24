import type { ThreadReplyResponse } from '@app/contracts';

/**
 * The rules by which the thread panel follows its end (UL-851), as functions of numbers. The panel
 * remembers whether it follows: measured after a reply has made the list taller, a reader who
 * stood at the end would look scrolled up.
 */

/** How close to the end (px) a reader who scrolls down has to come to reach it. */
const AT_END_SLACK_PX = 48;
/** Offsets are fractions of a pixel, sizes are rounded: the very end can measure this far off. */
const ROUNDING_PX = 1;

export type ScrollMetrics = Pick<HTMLElement, 'scrollHeight' | 'clientHeight' | 'scrollTop'>;

const gapBelow = ({ scrollHeight, clientHeight, scrollTop }: ScrollMetrics) =>
  scrollHeight - clientHeight - scrollTop;

/** Whether nothing of the thread is below the viewport. Replies not loaded yet are below it. */
export function isAtVeryEnd(metrics: ScrollMetrics, hasNextPage: boolean): boolean {
  return !hasNextPage && gapBelow(metrics) <= ROUNDING_PX;
}

/** Whether the newest reply is as good as on screen. */
export function isNearEnd(metrics: ScrollMetrics, hasNextPage: boolean): boolean {
  return !hasNextPage && gapBelow(metrics) <= AT_END_SLACK_PX;
}

/**
 * Whether the panel follows its end after a scroll. A move up, however small, is the reader's and
 * ends it, unless the list only got shorter and still stands at its end. An offset that did not go
 * up never ends it: a scroll event can come when the list has already grown again.
 */
export function followsAfterScroll({
  wasFollowing,
  previousTop,
  metrics,
  hasNextPage,
}: {
  wasFollowing: boolean;
  previousTop: number;
  metrics: ScrollMetrics;
  hasNextPage: boolean;
}): boolean {
  if (gapBelow(metrics) <= ROUNDING_PX) return wasFollowing || !hasNextPage;
  if (metrics.scrollTop < previousTop) return false;
  return wasFollowing || isNearEnd(metrics, hasNextPage);
}

/**
 * How many replies of other people came after the first `seenCount`. `threadSeq` is gapless and a
 * deleted reply still counts, so the root's `replyCount` is the number of the newest reply, loaded
 * or not. It can arrive out of order, hence never below zero. `replies` are the ones whose author is
 * known, in any order; one may come twice.
 */
export function newReplyCount(
  replyCount: number,
  seenCount: number,
  replies: readonly Pick<ThreadReplyResponse, 'authorId' | 'threadSeq'>[],
  currentUserId: string | undefined,
): number {
  const own = new Set<number>();
  for (const { authorId, threadSeq } of replies) {
    if (authorId === currentUserId && threadSeq > seenCount && threadSeq <= replyCount) {
      own.add(threadSeq);
    }
  }
  return Math.max(0, replyCount - seenCount - own.size);
}
