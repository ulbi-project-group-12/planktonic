import { useEffect, useState } from 'react';
import type { ChannelUnread } from '@app/contracts';
import { isOwnForUnread } from '@/entities/channel';
import { firstUnreadInLoaded, type SeqAndAuthor, uniqueBySeq } from './unread-window';
import { VISIBLE_SHARE } from './visible-share';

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
 * The first row shown well enough to be read there (the rule of `useMarkRead`). A row cut off
 * further than that can only be read by scrolling up, so for the unread bar it lies above. When no
 * row is shown that well, the first one on screen at all.
 */
function firstReadableSeq(scroller: HTMLElement): string | undefined {
  const { top, bottom } = scroller.getBoundingClientRect();
  let firstOnScreen: string | undefined;
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-message-seq]')) {
    const rect = row.getBoundingClientRect();
    const seq = row.dataset.messageSeq;
    if (!seq || rect.bottom <= top) continue;
    if (rect.top >= bottom) break;
    const shown = Math.min(rect.bottom, bottom) - Math.max(rect.top, top);
    if (shown >= Math.min(rect.height, bottom - top) * VISIBLE_SHARE) return seq;
    firstOnScreen ??= seq;
  }
  return firstOnScreen;
}

/**
 * The seq of the first row readable in the currently shown feed, `undefined` while `enabled` is
 * false. Read at most once a frame, and the state only changes when that row does. Scrolling
 * changes it all the time: call this from a small component, not from the feed.
 */
export function useFirstVisibleSeq(
  channelId: string,
  scroller: HTMLElement | null,
  enabled: boolean,
): string | undefined {
  const [position, setPosition] = useState<
    { scroller: HTMLElement; channelId: string; seq: string } | undefined
  >();
  useEffect(() => {
    if (!scroller || !enabled) return undefined;
    let frame: number | undefined;
    const read = () => {
      frame = undefined;
      const seq = firstReadableSeq(scroller);
      setPosition((current) => {
        if (seq === undefined) return current?.scroller === scroller ? undefined : current;
        return current?.scroller === scroller &&
          current.channelId === channelId &&
          current.seq === seq
          ? current
          : { scroller, channelId, seq };
      });
    };
    // Measured in a frame: Virtuoso writes the rows of a new scroll offset after the scroll event.
    const update = () => {
      frame ??= requestAnimationFrame(read);
    };
    update();
    const mutations = new MutationObserver(update);
    mutations.observe(scroller, { childList: true, subtree: true });
    scroller.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      mutations.disconnect();
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [channelId, enabled, scroller]);
  return enabled && position?.scroller === scroller && position.channelId === channelId
    ? position.seq
    : undefined;
}

/** How many of the ascending `seqs` lie before `seq` (a binary search). */
function countBefore(seqs: readonly bigint[], seq: bigint): number {
  let low = 0;
  let high = seqs.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((seqs[middle] ?? seq) < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The loaded positions above the pointer: how many are foreign and own, and the newest of any. */
function loadedAbove(
  unread: Pick<ChannelUnread, 'lastReadSeq'>,
  messages: readonly SeqAndAuthor[],
  currentUserId: string,
): { foreign: number; own: number; newest: bigint } {
  const pointer = BigInt(unread.lastReadSeq);
  const above = uniqueBySeq(messages, currentUserId).filter(({ seq }) => BigInt(seq) > pointer);
  const own = above.filter((message) => isOwnForUnread(message, currentUserId)).length;
  return { foreign: above.length - own, own, newest: BigInt(above.at(-1)?.seq ?? pointer) };
}

/**
 * Whether the loaded rows reach further than the count explains: the list is older than the feed,
 * or a page not loaded holds messages of the user's own. Only a list load can tell (UL-796).
 */
export function isCountBehind(
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined,
  messages: readonly SeqAndAuthor[],
  currentUserId: string | undefined,
): boolean {
  if (!unread || currentUserId === undefined) return false;
  const { own, newest } = loadedAbove(unread, messages, currentUserId);
  return Number(newest - BigInt(unread.lastReadSeq)) - own > unread.unreadCount;
}

/** See `createUnreadAboveCounter`. */
type UnreadAboveCounter = (
  firstVisibleSeq: string | undefined,
  readThroughSeq: string | undefined,
) => number;

/**
 * How many unread messages lie above the first visible row. The loaded rows are walked once here;
 * the returned function runs while the person scrolls and only looks numbers up.
 *
 * `seq` is gapless and the api returns every position, tombstones included. When every position from
 * the first unread one to the viewport is loaded, the foreign ones among them are the answer.
 * Otherwise the rows loaded without a hole up to the live end say how many foreign messages lie at
 * or after a position in them, and the rest of the server's count lies above. With a hole on both
 * sides of the viewport (a jump across pages not loaded yet) the client cannot know on which side
 * the messages in the holes are, and the count stays at the channel's total, or at the number of
 * positions above that can be unread when that is less.
 *
 * The total can lag behind rows the feed has recovered itself. Once the loaded rows prove that, the
 * positions above that are not loaded count as unread: rather too many than too few.
 *
 * `readThroughSeq` is how far this visit has read: the server confirms it a moment later, and
 * messages just read must not show up as skipped meanwhile, nor stay in the total.
 */
export function createUnreadAboveCounter({
  unread,
  messages,
  currentUserId,
  liveReachesEnd,
}: {
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined;
  messages: readonly SeqAndAuthor[];
  currentUserId: string | undefined;
  /** Whether the live rows' newest end is the channel's newest end, not an evicted history page. */
  liveReachesEnd: boolean;
}): UnreadAboveCounter {
  const firstUnread = firstUnreadPosition(unread, messages, currentUserId);
  if (!unread || firstUnread === null) return () => 0;
  const { unreadCount } = unread;
  const pointer = BigInt(unread.lastReadSeq);

  /** Foreign messages from each covered position to the live end, newest first. */
  const foreignFromEnd: number[] = [];
  let newest: bigint | undefined;
  const isForeign = (message: SeqAndAuthor) =>
    currentUserId !== undefined && !isOwnForUnread(message, currentUserId);
  const loaded = currentUserId === undefined ? [] : uniqueBySeq(messages, currentUserId);
  /** Loaded foreign unread positions, oldest first. */
  const loadedForeign = loaded
    .filter(isForeign)
    .map((message) => BigInt(message.seq))
    .filter((seq) => seq > pointer);
  if (liveReachesEnd) {
    let foreign = 0;
    for (const message of [...loaded].reverse()) {
      const seq = BigInt(message.seq);
      newest ??= seq;
      if (seq <= pointer || newest - seq !== BigInt(foreignFromEnd.length)) break;
      if (isForeign(message)) foreign += 1;
      foreignFromEnd.push(foreign);
    }
  }
  const foreignFrom = (seq: bigint): number | undefined =>
    newest === undefined ? undefined : foreignFromEnd[Number(newest - seq)];

  const loadedSeqs = loaded.map((message) => BigInt(message.seq));
  /** How many of the ascending `seqs` lie in `[from, to)`. */
  const countBetween = (seqs: readonly bigint[], from: bigint, to: bigint): number =>
    countBefore(seqs, to) - countBefore(seqs, from);

  return (firstVisibleSeq, readThroughSeq) => {
    if (firstVisibleSeq === undefined) return 0;
    const visible = BigInt(firstVisibleSeq);
    const local = BigInt(readThroughSeq ?? 0);
    const next = (local > pointer ? local : pointer) + 1n;
    // Nothing unread lies above the first unread position, whatever is loaded after it.
    if (visible <= next || visible <= BigInt(firstUnread)) return 0;
    const provenAbove = countBetween(loadedForeign, next, visible);
    const unloadedAbove = Number(visible - next) - countBetween(loadedSeqs, next, visible);
    // Every position above is loaded: the number is known, whatever the total says.
    if (unloadedAbove === 0) return provenAbove;
    // More is loaded than the total counts, so it is old: any position not loaded may be unread.
    const most = provenAbove + unloadedAbove;
    if (loadedForeign.length > unreadCount) return most;
    const readHere = countBetween(loadedForeign, pointer + 1n, next);
    const total = unreadCount - (foreignFrom(visible) ?? 0);
    // The total may be old and miss what is not loaded: what was read here never hides the bar.
    const left = total > 0 ? Math.max(1, total - readHere) : 0;
    return Math.min(most, Math.max(provenAbove, left));
  };
}

/**
 * Where “go to the first unread” jumps. Loaded contiguous rows may prove a later foreign position
 * when own rows immediately follow the pointer; otherwise `lastReadSeq + 1` is the earliest
 * possible unread position. If that position turns out to be the reader's own, the window simply
 * starts immediately before the first foreign one. A count of zero is wrong when a foreign message
 * above the pointer is loaded: the list is older than the feed (UL-796).
 */
export function firstUnreadPosition(
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined,
  messages: readonly SeqAndAuthor[],
  currentUserId: string | undefined,
): string | null {
  if (!unread) return null;
  if (unread.unreadCount === 0) {
    if (currentUserId === undefined) return null;
    if (loadedAbove(unread, messages, currentUserId).foreign === 0) return null;
  }
  return (
    firstUnreadInLoaded(messages, unread.lastReadSeq, currentUserId) ??
    (BigInt(unread.lastReadSeq) + 1n).toString()
  );
}
