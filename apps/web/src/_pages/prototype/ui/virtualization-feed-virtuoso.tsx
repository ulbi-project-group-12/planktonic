'use client';

import { useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Virtuoso } from 'react-virtuoso';
import { Spinner, Typography } from '@/shared/ui';
import { useSpikeFeed } from '../model/virtualization-feed';
import type { SpikeMetrics } from '../model/virtualization-metrics';
import { VirtualizationMessageRow } from './virtualization-message-row';

// EXPERIMENTAL (UL-188 spike): react-virtuoso candidate. Its chat idiom is `firstItemIndex`: a
// prepend is announced by shrinking the index of the first row, and Virtuoso compensates the
// scroll position internally. `initialTopMostItemIndex: 'LAST'` opens on the newest row (the
// option is a data index, not offset by `firstItemIndex`), and `computeItemKey` keys rows by
// message id so a prepend never re-keys mounted rows.

/** Any large base keeps every item index positive across ~45 prepends of 100. */
const START_INDEX = 1_000_000;

interface FeedProps {
  metrics: SpikeMetrics;
  /** Hands the scroll element to the page (scroll test and DOM-row counting). */
  onScroller: (element: HTMLElement) => void;
}

export function VirtuosoSpikeFeed({ metrics, onScroller }: FeedProps) {
  const t = useTranslations('chat.prototype.virtualization');
  const scrollerRef = useRef<HTMLElement | null>(null);
  const getScroller = useCallback(() => scrollerRef.current, []);
  const { messages, status, hasMore, loadingOlder, olderFailed, loadOlder } = useSpikeFeed(
    metrics,
    getScroller,
  );

  const setScrollerRef = useCallback(
    (element: HTMLElement | Window | null) => {
      const el = element instanceof HTMLElement ? element : null;
      scrollerRef.current = el;
      if (el !== null) onScroller(el);
    },
    [onScroller],
  );

  // Prepend shifts every data index down by the page size; firstItemIndex shifts with it so the
  // same message keeps the same item index and Virtuoso holds the scroll position.
  const firstItemIndex = START_INDEX - messages.length;

  if (status === 'error') {
    return (
      <div className="flex h-full items-center justify-center">
        <Typography color="text-secondary">{t('loadFailed')}</Typography>
      </div>
    );
  }
  if (status === 'loading' || messages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Fixed-height status strip above the scroller: toggling it never shifts row offsets. */}
      <div className="flex h-7 shrink-0 items-center justify-center">
        {loadingOlder ? (
          <Spinner />
        ) : olderFailed ? (
          <Typography as="span" size="caption" color="text-secondary">
            {t('olderFailed')}
          </Typography>
        ) : hasMore ? null : (
          <Typography as="span" size="caption" color="text-muted">
            {t('startOfChannel')}
          </Typography>
        )}
      </div>
      <Virtuoso
        className="min-h-0 flex-1"
        data={messages}
        firstItemIndex={firstItemIndex}
        initialTopMostItemIndex={{ index: 'LAST' }}
        computeItemKey={(_, message) => message.id}
        startReached={loadOlder}
        scrollerRef={setScrollerRef}
        increaseViewportBy={{ top: 400, bottom: 400 }}
        rangeChanged={(range) => {
          const first = messages[range.startIndex - firstItemIndex];
          const last = messages[range.endIndex - firstItemIndex];
          metrics.visibleFirstSeq = first?.seq;
          metrics.visibleLastSeq = last?.seq;
        }}
        itemContent={(_, message) => <VirtualizationMessageRow message={message} />}
      />
    </div>
  );
}
