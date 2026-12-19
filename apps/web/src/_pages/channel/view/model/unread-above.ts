import { useEffect, useState } from 'react';
import type { ChannelUnread, MessageResponse } from '@app/contracts';
import { firstUnreadInLoaded } from './unread-window';

type SeqAndAuthor = Pick<MessageResponse, 'seq' | 'authorId'>;

/** Where the reader was in one channel: a row's `seq` means nothing in another channel. */
export interface ReadingPosition {
  channelId: string;
  seq: string;
  top: number;
}

/**
 * The first message row on screen. A virtual list renders the rows of a new scroll offset a frame
 * or more after the scroll: until then the rows in the DOM can all lie outside the viewport, and
 * none of them is where the reader is, so there is no position to read.
 */
export function readFeedPosition(
  scroller: HTMLElement,
  channelId: string,
): ReadingPosition | undefined {
  const { top, bottom } = scroller.getBoundingClientRect();
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-message-seq]')) {
    const rect = row.getBoundingClientRect();
    const seq = row.dataset.messageSeq;
    if (seq && rect.bottom > top) {
      return rect.top < bottom ? { channelId, seq, top: rect.top - top } : undefined;
    }
  }
  return undefined;
}

/**
 * The seq of the first row visible in the currently shown feed. Kept as state because the unread
 * bar depends on it; the value only changes when that first row's seq does, not on every pixel.
 */
export function useFirstVisibleSeq(
  channelId: string,
  scroller: HTMLElement | null,
): string | undefined {
  const [position, setPosition] = useState<
    { scroller: HTMLElement; channelId: string; seq: string } | undefined
  >();
  useEffect(() => {
    if (!scroller) return undefined;
    const update = () => {
      const next = readFeedPosition(scroller, channelId);
      setPosition((current) => {
        if (!next) return current?.scroller === scroller ? undefined : current;
        return current?.scroller === scroller &&
          current.channelId === next.channelId &&
          current.seq === next.seq
          ? current
          : { scroller, ...next };
      });
    };
    // Measured in a frame: Virtuoso writes the rows of a new scroll offset after the scroll event.
    const frame = requestAnimationFrame(update);
    const mutations = new MutationObserver(update);
    mutations.observe(scroller, { childList: true, subtree: true });
    scroller.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [channelId, scroller]);
  return position?.scroller === scroller && position.channelId === channelId
    ? position.seq
    : undefined;
}

function bySeq(a: SeqAndAuthor, b: SeqAndAuthor): number {
  const left = BigInt(a.seq);
  const right = BigInt(b.seq);
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSorted(messages: readonly SeqAndAuthor[]): SeqAndAuthor[] {
  const byPosition = new Map<string, SeqAndAuthor>();
  for (const message of messages) byPosition.set(BigInt(message.seq).toString(), message);
  return [...byPosition.values()].sort(bySeq);
}

/**
 * Foreign unread messages above `start` can be subtracted exactly only when the loaded rows cover
 * every seq position from `start` through the newest known live row. Seq is gapless and every
 * position, including a tombstone, is returned by the api; a hole therefore means authorship is
 * unknown, not that the position does not exist.
 */
function foreignAtOrAfterCovered(
  messages: readonly SeqAndAuthor[],
  start: bigint,
  currentUserId: string,
): { complete: boolean; count: number } {
  const rows = uniqueSorted(messages);
  const newest = rows.at(-1);
  if (!newest || start > BigInt(newest.seq)) return { complete: true, count: 0 };
  const firstIndex = rows.findIndex((message) => BigInt(message.seq) >= start);
  if (firstIndex < 0) return { complete: true, count: 0 };
  const firstRow = rows[firstIndex];
  if (firstRow === undefined) return { complete: true, count: 0 };
  const first = BigInt(firstRow.seq);
  if (first !== start) return { complete: false, count: 0 };

  let expected = start;
  let count = 0;
  const me = currentUserId.toLowerCase();
  for (const message of rows.slice(firstIndex)) {
    const seq = BigInt(message.seq);
    if (seq !== expected) return { complete: false, count: 0 };
    if (message.authorId.toLowerCase() !== me) count += 1;
    expected = seq + 1n;
  }
  return { complete: true, count };
}

/**
 * How many unread messages lie above the first visible row. The server's count is exact but only
 * aggregate; the exact spatial count is available when the rows from the viewport to the newest
 * live end are contiguously loaded: then every unread foreign message at or after the viewport can
 * be subtracted, and own messages anywhere in the channel are already excluded by the server
 * count. When that coverage is incomplete (a jump across pages not loaded yet), the client cannot
 * know how the remaining foreign positions distribute across the gap without an api change. The
 * count then conservatively stays at the exact channel total rather than risking the loss of one —
 * except at or before the first unread position itself, where ordering alone proves that none is
 * above the viewport.
 */
export function countUnreadAbove({
  unread,
  firstVisibleSeq,
  messages,
  currentUserId,
  liveReachesEnd,
}: {
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined;
  firstVisibleSeq: string | undefined;
  messages: readonly SeqAndAuthor[];
  currentUserId: string | undefined;
  /** Whether the live rows' newest end is the channel's newest end, not an evicted history page. */
  liveReachesEnd: boolean;
}): number {
  if (!unread || unread.unreadCount <= 0 || firstVisibleSeq === undefined) return 0;
  const pointer = BigInt(unread.lastReadSeq);
  const firstVisible = BigInt(firstVisibleSeq);
  // Nothing unread can lie above the first unread position itself. That ordering fact holds even
  // when the pages after it are not loaded, in which case the subtraction below cannot distribute
  // the aggregate count and has to stay conservative.
  const firstUnread = firstUnreadPosition(unread, messages, currentUserId);
  if (firstUnread !== null && firstVisible <= BigInt(firstUnread)) return 0;
  if (currentUserId === undefined || !liveReachesEnd) return unread.unreadCount;

  const start = firstVisible > pointer + 1n ? firstVisible : pointer + 1n;
  const covered = foreignAtOrAfterCovered(messages, start, currentUserId);
  if (!covered.complete) return unread.unreadCount;
  return Math.max(0, unread.unreadCount - covered.count);
}

/**
 * Where “go to the first unread” jumps. Loaded contiguous rows may prove a later foreign position
 * when own rows immediately follow the pointer; otherwise `lastReadSeq + 1` is the earliest
 * possible unread position. If that position turns out to be the reader's own, the window simply
 * starts immediately before the first foreign one.
 */
export function firstUnreadPosition(
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined,
  messages: readonly SeqAndAuthor[],
  currentUserId: string | undefined,
): string | null {
  if (!unread || unread.unreadCount === 0) return null;
  return (
    firstUnreadInLoaded(messages, unread.lastReadSeq, currentUserId) ??
    (BigInt(unread.lastReadSeq) + 1n).toString()
  );
}
