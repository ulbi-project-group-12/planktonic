import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'zustand';
import type { StoreApi } from 'zustand';
import type { ChannelUnread } from '@app/contracts';
import { useMarkChannelEndRead } from '@/entities/channel';
import { createUnreadAboveCounter, useFirstVisibleSeq } from '../model/unread-above';
import type { SeqAndAuthor } from '../model/unread-window';
import type { ReadThrough } from '../model/use-mark-read';
import { UnreadAboveBar } from './unread-above-bar';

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
  /** The bar took its height from the feed. */
  onShown: () => void;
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
  onShown,
}: ChannelUnreadAboveProps) {
  const lastReadSeq = unread?.lastReadSeq;
  const unreadCount = unread?.unreadCount ?? 0;
  const firstVisibleSeq = useFirstVisibleSeq(channelId, scroller, unreadCount > 0);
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

  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  useLayoutEffect(() => {
    if (shown) onShownRef.current();
  }, [shown]);

  const markAllRead = useMarkChannelEndRead();
  const { isError, reset } = markAllRead;
  // A failed mark belongs to the bar it was pressed in, not to the next one.
  useEffect(() => {
    if (!shown && isError) reset();
  }, [shown, isError, reset]);

  const barRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef(scroller);
  scrollerRef.current = scroller;
  return (
    <div ref={barRef}>
      <UnreadAboveBar
        count={count}
        markPending={markAllRead.isPending}
        markError={markAllRead.error}
        markSucceeded={markAllRead.isSuccess}
        onGo={onGo}
        onMarkAllRead={() => {
          markAllRead.mutate(channelId, {
            onSuccess: () => {
              // The pressed button goes away with the bar. Somebody who moved on to the composer
              // meanwhile keeps their focus.
              const focused = document.activeElement;
              if (focused === document.body || barRef.current?.contains(focused)) {
                scrollerRef.current?.focus();
              }
            },
          });
        }}
      />
    </div>
  );
}
