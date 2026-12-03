import { useCallback, useEffect, useRef, useState } from 'react';
import type { MessageResponse } from '@app/contracts';
import { fetchSpikeMessages } from '../api/virtualization-api';
import {
  captureAnchor,
  type CapturedAnchor,
  type SpikeMetrics,
  usePrependDriftEffect,
} from './virtualization-metrics';

// EXPERIMENTAL (UL-188 spike): the identical data scenario both virtualization libraries run.
// One shared hook fetches the newest page and then prepends history page by page; each feed only
// differs in how it renders the same `messages` array.

/** The seeded channel (prisma/seed-long-channel.ts, LONG_CHANNEL_ID). */
export const SPIKE_CHANNEL_ID = '00000000-0000-7000-8000-000000000006';
const PAGE_SIZE = '100';

export interface SpikeFeed {
  readonly messages: MessageResponse[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  /** True when a prepend fetch failed; the next top-reached retries. */
  readonly olderFailed: boolean;
  readonly loadOlder: () => void;
}

/**
 * The benchmark scenario: open on the newest `PAGE_SIZE` messages; every call of `loadOlder`
 * (triggered by the feed when scrolled to the top) prepends the page before the oldest known
 * `seq`. `getScroller` hands over the scroll element so the shared drift recorder can mark the
 * row under the viewport top right before each prepend commits.
 */
export function useSpikeFeed(
  metrics: SpikeMetrics,
  getScroller: () => HTMLElement | null,
): SpikeFeed {
  const [messages, setMessages] = useState<MessageResponse[]>([]);
  const [status, setStatus] = useState<SpikeFeed['status']>('loading');
  const [hasMore, setHasMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const inFlightRef = useRef(false);
  const pendingAnchorRef = useRef<CapturedAnchor | undefined>(undefined);

  usePrependDriftEffect(pendingAnchorRef, messages.length, getScroller, metrics);

  // Automation hook (UL-188): the harness reads the loaded seq list to check for gaps and
  // duplicates after every prepend.
  useEffect(() => {
    (window as Window & { __spikeSeqs?: string[] }).__spikeSeqs = messages.map(
      (message) => message.seq,
    );
  }, [messages]);

  // Open time: mount → the first paint that contains the newest page. The rAF waits past the
  // commit's paint, whichever library rendered it — identical measurement for both.
  useEffect(() => {
    if (metrics.openMs !== undefined || messages.length === 0) return;
    const raf = requestAnimationFrame(() => {
      metrics.openMs = performance.now() - metrics.mountedAt;
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [messages.length, metrics]);

  useEffect(() => {
    let cancelled = false;
    fetchSpikeMessages(SPIKE_CHANNEL_ID, { limit: PAGE_SIZE }).then(
      (page) => {
        if (cancelled) return;
        setMessages([...page.messages]);
        setHasMore(page.hasMore);
        metrics.pagesLoaded += 1;
        setStatus('ready');
      },
      (error: unknown) => {
        if (cancelled) return;
        console.warn('virtualization spike: could not load messages', error);
        setStatus('error');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [metrics]);

  const loadOlder = useCallback(() => {
    const oldest = messages[0];
    if (inFlightRef.current || !hasMore || oldest === undefined) return;
    inFlightRef.current = true;
    setLoadingOlder(true);
    setOlderFailed(false);
    fetchSpikeMessages(SPIKE_CHANNEL_ID, {
      beforeSeq: oldest.seq,
      limit: PAGE_SIZE,
    })
      .then(
        (page) => {
          // Mark the row pinned under the viewport top before React touches the DOM; the drift
          // effect in usePrependDriftEffect scores the library's compensation after the paint.
          const scroller = getScroller();
          pendingAnchorRef.current = scroller === null ? undefined : captureAnchor(scroller);
          setMessages((current) => {
            const known = new Set(current.map((message) => message.id));
            const fresh = page.messages.filter((message) => !known.has(message.id));
            return [...fresh, ...current];
          });
          setHasMore(page.hasMore);
          metrics.pagesLoaded += 1;
        },
        (error: unknown) => {
          console.warn('virtualization spike: could not prepend history', error);
          setOlderFailed(true);
        },
      )
      .finally(() => {
        inFlightRef.current = false;
        setLoadingOlder(false);
      });
  }, [getScroller, hasMore, messages, metrics]);

  return { messages, status, hasMore, loadingOlder, olderFailed, loadOlder };
}
