import { useEffect } from 'react';
import { useSendChannelRead } from '@/entities/channel';
import { createReadTracker } from './read-tracker';

/** The rows of the feed carry their seq (MessageRow); pending sends have none and never count. */
const ROW_SELECTOR = '[data-message-seq]';

/** At least this share of a row, or of the viewport for a row taller than it, must be visible. */
const VISIBLE_SHARE = 0.5;

/**
 * Callbacks every 5 % of a row: a row much taller than the viewport never reaches
 * `VISIBLE_SHARE` of itself, and only a fresh callback tells it now fills half the viewport.
 */
const THRESHOLDS = Array.from({ length: 21 }, (_, step) => step / 20);

function isTabActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

function isOnScreen(entry: IntersectionObserverEntry): boolean {
  if (!entry.isIntersecting) return false;
  const viewport = entry.rootBounds?.height ?? 0;
  return (
    entry.intersectionRatio >= VISIBLE_SHARE ||
    (viewport > 0 && entry.intersectionRect.height >= viewport * VISIBLE_SHARE)
  );
}

/**
 * Marks the open channel read as its messages are actually read (UL-231): the feed's rows are
 * watched with an `IntersectionObserver` rooted at the scroller, and a `MutationObserver` picks up
 * the rows the virtual list mounts and unmounts while scrolling. Page Visibility and window focus
 * decide whether what is on screen counts (see `createReadTracker`). Leaving the channel sends
 * what was read and not sent yet at once.
 */
export function useMarkRead(channelId: string, scroller: HTMLElement | null): void {
  const send = useSendChannelRead();

  useEffect(() => {
    if (!scroller || typeof IntersectionObserver === 'undefined') return;
    const tracker = createReadTracker((seq) => send(channelId, seq), { active: isTabActive() });
    const intersections = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const seq = (entry.target as HTMLElement).dataset.messageSeq;
          if (seq) tracker.update(entry.target, seq, isOnScreen(entry));
        }
      },
      { root: scroller, threshold: THRESHOLDS },
    );
    const watch = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      if (node.matches(ROW_SELECTOR)) intersections.observe(node);
      for (const row of node.querySelectorAll(ROW_SELECTOR)) intersections.observe(row);
    };
    const forget = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      const rows = node.matches(ROW_SELECTOR) ? [node] : [...node.querySelectorAll(ROW_SELECTOR)];
      for (const row of rows) {
        intersections.unobserve(row);
        const seq = (row as HTMLElement).dataset.messageSeq;
        if (seq) tracker.update(row, seq, false);
      }
    };
    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach(watch);
        record.removedNodes.forEach(forget);
      }
    });
    watch(scroller);
    mutations.observe(scroller, { childList: true, subtree: true });

    const onActivity = () => {
      tracker.setActive(isTabActive());
    };
    document.addEventListener('visibilitychange', onActivity);
    window.addEventListener('focus', onActivity);
    window.addEventListener('blur', onActivity);
    return () => {
      document.removeEventListener('visibilitychange', onActivity);
      window.removeEventListener('focus', onActivity);
      window.removeEventListener('blur', onActivity);
      mutations.disconnect();
      intersections.disconnect();
      tracker.dispose();
    };
  }, [channelId, scroller, send]);
}
