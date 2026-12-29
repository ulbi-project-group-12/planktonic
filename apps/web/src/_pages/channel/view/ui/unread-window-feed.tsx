import { useTranslations } from 'next-intl';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import type { MessageResponse } from '@app/contracts';
import { cn } from '@/shared/lib';
import { Button, Spinner, Typography } from '@/shared/ui';
import { buildFeedRows, type FeedRow } from '../model/messages';
import type { UnreadWindowQuery } from '../model/unread-window';
import { showStartOfTallRow } from './tall-row';

// Virtuoso requires positive indices; the feed can grow upwards by the whole channel history.
const WINDOW_BASE_INDEX = 1_000_000_000;
const EMPTY: readonly MessageResponse[] = [];
/** How near its end (px) a list counts as standing there: Virtuoso's own threshold. */
const AT_END_PX = 4;

/** A list that is only opening keeps its rows hidden: its first scroll is still to come. */
function isOpening(list: HTMLElement): boolean {
  const row = list.querySelector('[data-item-index]');
  return row !== null && getComputedStyle(row).visibility === 'hidden';
}

/** Where the feed opens: the first message at or after the unread seq, or the newest one. */
export function firstUnreadIndex(messages: readonly MessageResponse[], aroundSeq: string): number {
  const target = BigInt(aroundSeq);
  const index = messages.findIndex((message) => BigInt(message.seq) >= target);
  return index === -1 ? Math.max(0, messages.length - 1) : index;
}

/**
 * Virtuoso's index of the feed's first row. `seq` is gapless within a channel (it is allocated
 * in the insert's transaction), so counting from it moves the index back by exactly the number of
 * rows a page prepends, and forward by the rows `maxPages` drops: the reading position stays put.
 */
export function windowFirstItemIndex(
  messages: readonly MessageResponse[],
  aroundSeq: string,
): number {
  const first = messages[0];
  if (!first) return WINDOW_BASE_INDEX;
  // The anchor must not depend on the loaded pages, or the offsets jump as pages arrive. A seq
  // past the base (a hand-typed `?aroundSeq=` far beyond the channel's end) is capped at it, so
  // the index stays positive: it is then the first message's own seq.
  const base = BigInt(WINDOW_BASE_INDEX);
  const anchor = BigInt(aroundSeq) > base ? base : BigInt(aroundSeq);
  return WINDOW_BASE_INDEX + Number(BigInt(first.seq) - anchor);
}

interface UnreadWindowFeedProps {
  channelId: string;
  aroundSeq: string;
  feed: UnreadWindowQuery;
  currentUserId: string | undefined;
  renderRow: (row: FeedRow) => ReactNode;
  /** Receives the list's scroller: the read marks watch its rows (UL-231). */
  scrollerRef: (element: HTMLElement | Window | null) => void;
  /**
   * Back to the live feed: at the newest messages (the button), or at `newestSeq` when the window
   * reached its end (newer messages that arrived meanwhile then wait below it).
   */
  onLeave: (newestSeq?: string) => void;
  /**
   * A message of the loaded rows to show instead of the one the window was opened around (UL-865).
   * The list is mounted anew for it: one that still opens would undo any other scroll.
   */
  goTo?: { key: string; seq: string } | null;
  /**
   * A jump to a message (a search hit, UL-366): the window opens centred on it, not at the top. A
   * message taller than the window opens at its start.
   */
  centered?: boolean;
  /** The row to highlight, from `useJumpHighlight` in the parent: it outlives this window. */
  highlightSeq?: string | null;
  /** Another message is being looked up (a link, UL-861); the feed status region announces it. */
  busy?: boolean;
}

/** How long a jumped-to message stays highlighted. */
export const HIGHLIGHT_MS = 2000;

/**
 * The seq to highlight after a jump (UL-366): `seq` until `HIGHLIGHT_MS` after `ready` turned
 * true, then `null`. `ready` says the jumped-to row can be on screen (its page has loaded), so a
 * slow load does not use up the highlight behind a spinner. A new `seq` starts over, including the
 * same seq again after another one, and so does a new `key`: the same pin pressed again.
 */
export function useJumpHighlight(
  seq: string | null,
  ready: boolean,
  key: string | null = null,
): string | null {
  const [state, setState] = useState<{ seq: string | null; key: string | null; expired: boolean }>({
    seq,
    key,
    expired: false,
  });
  let current = state;
  if (current.seq !== seq || current.key !== key) {
    current = { seq, key, expired: false };
    setState(current);
  }
  useEffect(() => {
    if (seq === null || !ready) return undefined;
    const timer = setTimeout(() => {
      setState((previous) =>
        previous.seq === seq && previous.key === key ? { seq, key, expired: true } : previous,
      );
    }, HIGHLIGHT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [seq, key, ready]);
  return current.expired ? null : current.seq;
}

/**
 * The frame of one feed row, in the window and in the live feed alike. A highlighted row only
 * changes colour: no border or padding, so nothing shifts when it fades.
 */
export function FeedRowFrame({
  row,
  highlightSeq,
  children,
}: {
  row: FeedRow;
  highlightSeq: string | null;
  children: ReactNode;
}) {
  const highlighted = row.status === 'confirmed' && row.message.seq === highlightSeq;
  return (
    <div
      className={cn(
        'rounded-md py-0.5 transition-colors duration-700',
        highlighted && 'bg-warning-subtle',
      )}
      data-highlighted={highlighted ? true : undefined}
    >
      {children}
    </div>
  );
}

/**
 * The channel opened on its first unread message (UL-233): a separate list over the unread feed,
 * paged older at the top and newer at the bottom. Reaching the newest messages hands over to the
 * live feed, which then opens at its end, where the reader already is.
 */
export function UnreadWindowFeed({
  channelId,
  aroundSeq,
  feed,
  currentUserId,
  renderRow,
  scrollerRef,
  onLeave,
  goTo = null,
  centered = false,
  highlightSeq = null,
  busy = false,
}: UnreadWindowFeedProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const messages = feed.data?.messages ?? EMPTY;
  // Confirmed rows only: own sends go to the live feed, which a send switches back to.
  const rows = useMemo(() => buildFeedRows(messages, [], currentUserId), [messages, currentUserId]);
  const firstIndex = windowFirstItemIndex(messages, aroundSeq);
  const openSeq = goTo?.seq ?? aroundSeq;
  const listRef = useRef<VirtuosoHandle>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const listElementRef = useRef<HTMLElement | null>(null);
  const setScrollers = useCallback(
    (element: HTMLElement | Window | null) => {
      listElementRef.current = element instanceof HTMLElement ? element : null;
      setScroller(listElementRef.current);
      scrollerRef(element);
    },
    [scrollerRef],
  );
  const openedIndexRef = useRef(0);
  openedIndexRef.current = firstUnreadIndex(messages, openSeq);
  useEffect(() => {
    if (!centered || !scroller) return undefined;
    return showStartOfTallRow(scroller, `[data-message-seq="${openSeq}"]`, () => {
      listRef.current?.scrollToIndex({ index: openedIndexRef.current, align: 'start' });
    });
  }, [centered, openSeq, scroller]);
  const {
    fetchNextPage,
    fetchPreviousPage,
    hasNextPage,
    hasPreviousPage,
    isFetchingNextPage,
    isFetchingPreviousPage,
  } = feed;
  const leaveAtEnd = () => {
    if (!hasNextPage && !feed.isFetching) onLeave(messages.at(-1)?.seq);
  };
  const leaveRef = useRef(leaveAtEnd);
  leaveRef.current = leaveAtEnd;
  const lookFrameRef = useRef(0);
  useEffect(
    () => () => {
      cancelAnimationFrame(lookFrameRef.current);
    },
    [],
  );
  const noteAtBottom = (atBottom: boolean) => {
    cancelAnimationFrame(lookFrameRef.current);
    if (!atBottom) return;
    const list = listElementRef.current;
    if (!list || !isOpening(list)) {
      leaveRef.current();
      return;
    }
    // With only its first row measured a list is as short as its viewport, and in slow frames that
    // is told as its end. Whether it stands there is seen once it has opened.
    const look = () => {
      if (list !== listElementRef.current) return;
      if (isOpening(list)) lookFrameRef.current = requestAnimationFrame(look);
      else if (list.scrollHeight - list.scrollTop - list.clientHeight <= AT_END_PX) {
        leaveRef.current();
      }
    };
    lookFrameRef.current = requestAnimationFrame(look);
  };

  if (!feed.data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
        {feed.isError ? (
          <>
            <Typography color="text-secondary">{t('loadFailed')}</Typography>
            <div className="flex gap-2">
              <Button type="button" variant="secondary" onClick={() => void feed.refetch()}>
                {tCommon('retry')}
              </Button>
              <Button
                type="button"
                variant="subtle"
                onClick={() => {
                  onLeave();
                }}
              >
                {t('backToLatest')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <Spinner size="l" aria-hidden />
            <Typography color="text-secondary">{t('loading')}</Typography>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <Virtuoso
        ref={listRef}
        key={goTo?.key ?? `${channelId}:${aroundSeq}`}
        role="log"
        aria-label={t('label')}
        className="min-h-0 flex-1 scroll-py-2 focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset"
        data={rows}
        firstItemIndex={firstIndex}
        initialTopMostItemIndex={{
          index: firstUnreadIndex(messages, openSeq),
          align: centered ? 'center' : 'start',
        }}
        computeItemKey={(_, row) => row.key}
        increaseViewportBy={{ top: 200, bottom: 200 }}
        // One fetch at a time per infinite query: a request in the other direction would be a no-op.
        startReached={() => {
          if (hasPreviousPage && !feed.isFetching) void fetchPreviousPage({ cancelRefetch: false });
        }}
        endReached={() => {
          if (hasNextPage && !feed.isFetching) void fetchNextPage({ cancelRefetch: false });
        }}
        scrollerRef={setScrollers}
        // The newest message is on screen: the live feed shows the same end, and keeps it live.
        atBottomStateChange={noteAtBottom}
        itemContent={(_, row) => (
          <FeedRowFrame row={row} highlightSeq={highlightSeq}>
            {renderRow(row)}
          </FeedRowFrame>
        )}
      />
      {isFetchingPreviousPage ? (
        <div className="absolute top-2 left-1/2 -translate-x-1/2">
          <Spinner size="s" role="status" aria-label={t('loadingOlder')} />
        </div>
      ) : null}
      <div className="absolute right-4 bottom-3 flex items-center gap-2">
        {isFetchingNextPage ? (
          <Spinner size="s" role="status" aria-label={t('loadingNewer')} />
        ) : busy ? (
          <Spinner size="s" aria-hidden />
        ) : null}
        <Button
          type="button"
          size="s"
          variant="secondary"
          onClick={() => {
            onLeave();
          }}
        >
          <ArrowDown className="size-3.5" aria-hidden />
          {t('backToLatest')}
        </Button>
      </div>
    </div>
  );
}
