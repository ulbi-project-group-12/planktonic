'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/shared/ui';
import {
  createSpikeMetrics,
  type SpikeMetrics,
  useFrameRecorder,
  useLongTaskObserver,
} from '../model/virtualization-metrics';
import { VirtuosoSpikeFeed } from './virtualization-feed-virtuoso';
import { VirtualizationMetricsOverlay } from './virtualization-metrics-overlay';

// EXPERIMENTAL (UL-188 spike): the benchmark page on the seeded `long-history` channel (5000
// messages). The comparison ran react-virtuoso vs @tanstack/react-virtual on the identical
// scenario (useSpikeFeed: newest 100 messages, prepend one 100-message history page at the top);
// Virtuoso won the spike and stayed — see the ticket for the numbers. Throwaway code: none of it
// ships to the product feed (that is UL-189).

const SCROLL_TEST_PX = 4000;
const SCROLL_TEST_MS = 3000;

export function VirtualizationSpikePage() {
  const t = useTranslations('chat.prototype.virtualization');
  // One record for the page's lifetime: the feed's fetch effects depend on it, so replacing it
  // would refetch the newest page and drop the loaded history.
  const [metrics] = useState(createSpikeMetrics);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const [scrollTestRunning, setScrollTestRunning] = useState(false);

  useLongTaskObserver(metrics);
  useFrameRecorder(metrics, scrollTestRunning);

  // Automation hook (UL-188): the measurement harness reads the live counters here instead of
  // scraping the overlay.
  useEffect(() => {
    (window as Window & { __spikeMetrics?: SpikeMetrics }).__spikeMetrics = metrics;
  }, [metrics]);

  const onScroller = useCallback((element: HTMLElement) => {
    scrollerRef.current = element;
  }, []);

  // The DOM-row counter can't come from the library's API honestly, so it just queries the
  // shared row attribute on a slow interval.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const el = scrollerRef.current;
      metrics.domRows = el?.querySelectorAll('[data-spike-seq]').length ?? 0;
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [metrics]);

  const runScrollTest = useCallback(() => {
    const el = scrollerRef.current;
    if (el === null || scrollTestRunning) return;
    metrics.framesTotal = 0;
    metrics.framesOver32ms = 0;
    metrics.frameMaxMs = 0;
    setScrollTestRunning(true);
    // Scroll down through already-rendered rows: pure scroll smoothness, no loads mid-test.
    const from = el.scrollTop;
    const distance = Math.min(SCROLL_TEST_PX, el.scrollHeight - el.clientHeight - from);
    const startedAt = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / SCROLL_TEST_MS);
      el.scrollTop = from + distance * progress;
      if (progress < 1) requestAnimationFrame(step);
      else setScrollTestRunning(false);
    };
    requestAnimationFrame(step);
  }, [metrics, scrollTestRunning]);

  // Clears the accumulated counters in place; open time, visible range and loaded pages describe
  // the current feed and stay.
  const reset = useCallback(() => {
    metrics.prependDriftsPx = [];
    metrics.longTaskCount = 0;
    metrics.longTaskTotalMs = 0;
    metrics.framesTotal = 0;
    metrics.framesOver32ms = 0;
    metrics.frameMaxMs = 0;
    setScrollTestRunning(false);
  }, [metrics]);

  return (
    <main className="flex h-full min-h-0 flex-col overflow-hidden">
      <header className="border-line flex shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2">
        <span className="rounded-button bg-warning-fill px-2 py-0.5 text-caption font-bold">
          {t('badge')}
        </span>
        <span className="text-body-s text-muted">{t('subtitle')}</span>
        <nav className="ml-auto flex items-center gap-2">
          <Button type="button" variant="secondary" size="s" onClick={runScrollTest}>
            {t('scrollTest')}
          </Button>
          <Button type="button" variant="secondary" size="s" onClick={reset}>
            {t('resetMetrics')}
          </Button>
        </nav>
      </header>
      <div className="relative min-h-0 flex-1">
        <VirtualizationMetricsOverlay metrics={metrics} scrollTestRunning={scrollTestRunning} />
        <VirtuosoSpikeFeed metrics={metrics} onScroller={onScroller} />
      </div>
    </main>
  );
}
