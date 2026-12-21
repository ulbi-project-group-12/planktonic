import { useEffect, useMemo, useRef } from 'react';
import { useStore } from 'zustand';
import type { StoreApi } from 'zustand';
import type { ChannelUnread } from '@app/contracts';
import { useDoubtUnreadCount, useMarkChannelEndRead } from '@/entities/channel';
import { createUnreadAboveCounter, isCountBehind, useFirstVisibleSeq } from '../model/unread-above';
import type { SeqAndAuthor } from '../model/unread-window';
import type { ReadThrough } from '../model/use-mark-read';
import { UnreadAboveBar } from './unread-above-bar';

/** A row can come a moment before its event has raised the count. */
const BEHIND_MS = 2_000;

/** What the mark's reply proves about the channel, for the announcement. */
function outcomeOf(complete: boolean | undefined): 'all' | 'part' | 'unknown' {
  if (complete === undefined) return 'unknown';
  return complete ? 'all' : 'part';
}

interface ChannelUnreadAboveProps {
  channelId: string;
  /** The scroller of the feed on screen, `null` until it is mounted and the window is decided. */
  scroller: HTMLElement | null;
  unread: ChannelUnread | undefined;
  messages: readonly SeqAndAuthor[];
  currentUserId: string | undefined;
  liveReachesEnd: boolean;
  readThrough: StoreApi<ReadThrough | null>;
  onGo: () => void;
}

/**
 * The unread bar of the open channel (UL-788). A component of its own because what it shows follows
 * the scroll position: the feed and its rows do not render again for that. Keyed by channel.
 */
export function ChannelUnreadAbove({
  channelId,
  scroller,
  unread,
  messages,
  currentUserId,
  liveReachesEnd,
  readThrough,
  onGo,
}: ChannelUnreadAboveProps) {
  const lastReadSeq = unread?.lastReadSeq;
  const unreadCount = unread?.unreadCount ?? 0;
  const behind = useMemo(
    () =>
      isCountBehind(
        lastReadSeq === undefined ? undefined : { lastReadSeq, unreadCount },
        messages,
        currentUserId,
      ),
    [lastReadSeq, unreadCount, messages, currentUserId],
  );
  const doubtUnreadCount = useDoubtUnreadCount();
  useEffect(() => {
    if (!behind) return undefined;
    const timer = setTimeout(() => {
      doubtUnreadCount(channelId);
    }, BEHIND_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [behind, channelId, doubtUnreadCount]);
  const firstVisibleSeq = useFirstVisibleSeq(channelId, scroller, unreadCount > 0 || behind);
  const readThroughSeq = useStore(readThrough, (state) =>
    state?.channelId === channelId ? state.seq : undefined,
  );
  const countAbove = useMemo(
    () =>
      createUnreadAboveCounter({
        unread: lastReadSeq === undefined ? undefined : { lastReadSeq, unreadCount },
        messages,
        currentUserId,
        liveReachesEnd,
      }),
    [lastReadSeq, unreadCount, messages, currentUserId, liveReachesEnd],
  );
  const count = countAbove(firstVisibleSeq, readThroughSeq);
  const shown = count > 0;

  const markAllRead = useMarkChannelEndRead();
  const { isError, reset } = markAllRead;
  // A failed mark belongs to the bar it was pressed in, not to the next one.
  useEffect(() => {
    if (!shown && isError) reset();
  }, [shown, isError, reset]);

  const barRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef(scroller);
  scrollerRef.current = scroller;
  // The bar can also go a moment after the mark that left newer messages unread.
  const focusWithBarRef = useRef(false);
  useEffect(() => {
    if (shown || !focusWithBarRef.current) return;
    focusWithBarRef.current = false;
    if (document.activeElement === document.body) scrollerRef.current?.focus();
  }, [shown]);
  return (
    <div ref={barRef}>
      <UnreadAboveBar
        count={count}
        markPending={markAllRead.isPending}
        markError={markAllRead.error}
        marked={markAllRead.data && outcomeOf(markAllRead.data.complete)}
        onGo={onGo}
        onMarkAllRead={() => {
          const loadedEnd = messages.reduce(
            (end, { seq }) => (BigInt(seq) > BigInt(end) ? seq : end),
            '0',
          );
          markAllRead.mutate(
            { channelId, loadedEnd },
            {
              onSuccess: ({ complete }) => {
                // The pressed button goes away with the bar, and stays with it while something is left
                // above. Somebody who moved on to the composer meanwhile keeps their focus.
                const focused = document.activeElement;
                const inBar = barRef.current?.contains(focused) === true;
                if (focused === document.body || (complete === true && inBar))
                  scrollerRef.current?.focus();
                else focusWithBarRef.current = inBar;
              },
            },
          );
        }}
      />
    </div>
  );
}
