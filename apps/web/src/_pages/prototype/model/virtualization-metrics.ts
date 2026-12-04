import { useEffect, useLayoutEffect, type RefObject } from 'react';

// EXPERIMENTAL (UL-188 spike): the benchmark's mutable counters. Not React state — the overlay
// polls them on an interval so a hot scroll loop never re-renders the tree.

/** Every number the overlay shows, in one mutable record (see the header comment). */
export interface SpikeMetrics {
  /** `performance.now()` at mount: the zero of `openMs`. */
  mountedAt: number;
  /** Mount → the newest page's first paint, ms. */
  openMs: number | undefined;
  /** Currently rendered first/last visible seq and the row count actually in the DOM. */
  visibleFirstSeq: string | undefined;
  visibleLastSeq: string | undefined;
  domRows: number;
  /** History pages pulled in so far (the first, newest page counts too). */
  pagesLoaded: number;
  /** Viewport drift of the anchored row after each prepend, px (0 = perfect position hold). */
  prependDriftsPx: number[];
  /** Main-thread tasks over 50 ms since mount. */
  longTaskCount: number;
  longTaskTotalMs: number;
  /** rAF deltas collected while the scroll test runs. */
  framesTotal: number;
  framesOver32ms: number;
  frameMaxMs: number;
}

export function createSpikeMetrics(): SpikeMetrics {
  return {
    mountedAt: performance.now(),
    openMs: undefined,
    visibleFirstSeq: undefined,
    visibleLastSeq: undefined,
    domRows: 0,
    pagesLoaded: 0,
    prependDriftsPx: [],
    longTaskCount: 0,
    longTaskTotalMs: 0,
    framesTotal: 0,
    framesOver32ms: 0,
    frameMaxMs: 0,
  };
}

const ROW_SELECTOR = '[data-spike-seq]';

/** The row the viewport currently starts at: what a prepend must keep in place. */
interface CapturedAnchor {
  seq: string;
  top: number;
}

/** First rendered row whose bottom edge is inside the viewport. */
export function captureAnchor(scroller: HTMLElement): CapturedAnchor | undefined {
  const scrollerTop = scroller.getBoundingClientRect().top;
  for (const row of scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    const rect = row.getBoundingClientRect();
    const seq = row.dataset.spikeSeq;
    if (rect.bottom > scrollerTop && seq !== undefined) {
      return { seq, top: rect.top };
    }
  }
  return undefined;
}

/** How far the anchored row moved since capture; undefined when it left the DOM. */
function driftOf(scroller: HTMLElement, anchor: CapturedAnchor): number | undefined {
  const row = scroller.querySelector<HTMLElement>(`[data-spike-seq="${anchor.seq}"]`);
  return row ? Math.abs(row.getBoundingClientRect().top - anchor.top) : undefined;
}

/**
 * Counts main-thread long tasks for the metrics record. `PerformanceObserver` with entryTypes
 * is unsupported in jsdom and some browsers, so the constructor call is guarded.
 */
export function useLongTaskObserver(metrics: SpikeMetrics): void {
  useEffect(() => {
    if (typeof PerformanceObserver === 'undefined') return;
    let observer: PerformanceObserver;
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          metrics.longTaskCount += 1;
          metrics.longTaskTotalMs += entry.duration;
        }
      });
      observer.observe({ entryTypes: ['longtask'] });
    } catch {
      return;
    }
    return () => {
      observer.disconnect();
    };
  }, [metrics]);
}

/**
 * Records rAF deltas while `running` (the scroll test). A delta over ~32 ms is a dropped frame
 * at 60 Hz.
 */
export function useFrameRecorder(metrics: SpikeMetrics, running: boolean): void {
  useEffect(() => {
    if (!running) return;
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const delta = now - last;
      last = now;
      metrics.framesTotal += 1;
      if (delta > 32) metrics.framesOver32ms += 1;
      if (delta > metrics.frameMaxMs) metrics.frameMaxMs = delta;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [metrics, running]);
}

/**
 * Prepend-drift plumbing, shared by both feeds so the measurement is identical: `useSpikeFeed`
 * stashes the top-of-viewport row just before committing a prepended page; this effect then
 * waits one rAF (past the library's own scroll compensation and the paint) and records how many
 * pixels that row actually moved.
 */
export function usePrependDriftEffect(
  pendingAnchor: RefObject<CapturedAnchor | undefined>,
  messagesLength: number,
  getScroller: () => HTMLElement | null,
  metrics: SpikeMetrics,
): void {
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    if (anchor === undefined) return;
    pendingAnchor.current = undefined;
    const scroller = getScroller();
    if (!scroller) return;
    const raf = requestAnimationFrame(() => {
      const drift = driftOf(scroller, anchor);
      if (drift !== undefined) metrics.prependDriftsPx.push(drift);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [pendingAnchor, messagesLength, getScroller, metrics]);
}

export type { CapturedAnchor };
