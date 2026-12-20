import { useEffect, useRef, useState } from 'react';
import { createStore, type StoreApi } from 'zustand';
import { useSendChannelRead } from '@/entities/channel';
import { getSessionGeneration, getSocket, isApiError } from '@/shared/api';
import { createReadTracker, type ReadTracker } from './read-tracker';
import { VISIBLE_SHARE } from './visible-share';

/** How far the open channel has been read without a gap in this tab, ahead of the server's answer. */
export interface ReadThrough {
  channelId: string;
  seq: string;
}

/** The rows of the feed carry their seq (MessageRow); pending sends have none and never count. */
const ROW_SELECTOR = '[data-message-seq]';

/**
 * Callbacks every 5 % of a row: a row much taller than the viewport never reaches
 * `VISIBLE_SHARE` of itself, and only a fresh callback tells it now fills half the viewport.
 */
const THRESHOLDS = Array.from({ length: 21 }, (_, step) => step / 20);

/** A refusal stays one: no access, no channel, a bad request. A full queue or a timeout passes. */
function canRetryMark(error: unknown): boolean {
  return !isApiError(error) || error.status >= 500 || error.status === 408 || error.status === 429;
}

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
 * Marks the open channel read as its messages are actually read (UL-231, UL-788): the feed's rows
 * are watched with an `IntersectionObserver` rooted at the scroller, and a `MutationObserver`
 * picks up the rows the virtual list mounts and unmounts while scrolling. Page Visibility and
 * window focus decide whether what is on screen counts (see `createReadTracker`). The tracker is
 * independent of the scroller: a jump window, the live feed and "back to latest" share one
 * per-visit memory of rows already read ahead, while switching channels starts a new one. Nothing
 * is read before the channel's stored pointer is known.
 *
 * Returns how far this visit has read as a store, not as state: it changes while the person scrolls,
 * and only the unread bar follows it.
 */
export function useMarkRead(
  channelId: string,
  scroller: HTMLElement | null,
  readThroughSeq: string | undefined,
  loadedOwnSeqs: readonly string[] = [],
): StoreApi<ReadThrough | null> {
  const send = useSendChannelRead();
  const [readThrough] = useState(() => createStore<ReadThrough | null>(() => null));
  const trackerRef = useRef<ReadTracker | null>(null);
  const readThroughRef = useRef(readThroughSeq);
  readThroughRef.current = readThroughSeq;
  const ready = readThroughSeq !== undefined;

  // One tracker per visit of the channel. It deliberately does not depend on the scroller: the
  // unread window and the live feed are two views of the same contiguous reading session.
  useEffect(() => {
    // What an earlier visit read and the server never confirmed is not read in this one.
    readThrough.setState(null, true);
    if (!ready) return undefined;
    const initial = readThroughRef.current;
    if (initial === undefined) return undefined;
    const session = getSessionGeneration();
    const sameSession = () => getSessionGeneration() === session;
    const sendMark = (seq: string) =>
      // What one user read says nothing about whoever signs in next.
      sameSession() ? send(channelId, seq) : Promise.reject(new Error('The session has ended'));
    const tracker = createReadTracker(sendMark, {
      active: isTabActive(),
      canRetry: (error) => sameSession() && canRetryMark(error),
      readThroughSeq: initial,
      onReadThrough: (seq) => {
        readThrough.setState({ channelId, seq }, true);
      },
    });
    trackerRef.current = tracker;
    // Followed for as long as the tracker lives, not only while a feed is on screen: the reader can
    // leave or come back while the first page or a window is still loading.
    const onActivity = () => {
      tracker.setActive(isTabActive());
    };
    document.addEventListener('visibilitychange', onActivity);
    window.addEventListener('focus', onActivity);
    window.addEventListener('blur', onActivity);
    const socket = getSocket();
    const onConnect = () => {
      tracker.reconnected();
    };
    socket.on('connect', onConnect);
    return () => {
      document.removeEventListener('visibilitychange', onActivity);
      window.removeEventListener('focus', onActivity);
      window.removeEventListener('blur', onActivity);
      socket.off('connect', onConnect);
      if (trackerRef.current === tracker) trackerRef.current = null;
      tracker.dispose();
    };
  }, [channelId, ready, readThrough, send]);

  // A mark reply or `read:updated` from another device moves the base forward. A stale list load
  // or a late older event can never move it back (`setReadThrough` is forward-only).
  useEffect(() => {
    if (readThroughSeq !== undefined) trackerRef.current?.setReadThrough(readThroughSeq);
  }, [readThroughSeq]);

  // Authorship belongs to the loaded message data, not to visibility: an own position never needs
  // a second on screen and never blocks the stretch. This matters when every skipped position is
  // own — the reader need not scroll through their own rows merely so the virtual list mounts them.
  useEffect(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    for (const seq of loadedOwnSeqs) tracker.noteOwn(seq);
  }, [channelId, ready, loadedOwnSeqs]);

  useEffect(() => {
    const tracker = trackerRef.current;
    if (!scroller || !tracker || typeof IntersectionObserver === 'undefined') return undefined;
    const watched = new Set<Element>();
    const intersections = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          updateRow(entry.target, isOnScreen(entry));
        }
      },
      { root: scroller, threshold: THRESHOLDS },
    );
    const updateRow = (row: Element, onScreen: boolean) => {
      const seq = (row as HTMLElement).dataset.messageSeq;
      if (seq) tracker.update(row, seq, onScreen);
    };
    const watch = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      if (node.matches(ROW_SELECTOR)) {
        watched.add(node);
        intersections.observe(node);
      }
      for (const row of node.querySelectorAll(ROW_SELECTOR)) {
        watched.add(row);
        intersections.observe(row);
      }
    };
    const forget = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      const rows = node.matches(ROW_SELECTOR) ? [node] : [...node.querySelectorAll(ROW_SELECTOR)];
      for (const row of rows) {
        watched.delete(row);
        intersections.unobserve(row);
        updateRow(row, false);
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
    return () => {
      mutations.disconnect();
      // The scroller itself can go away without per-row mutations (a feed swap or a reconnect).
      // Incomplete dwells must not finish off screen; rows whose second already completed stay in
      // the tracker's per-visit memory through exactly this `update(..., false)` path.
      for (const row of watched) updateRow(row, false);
      watched.clear();
      intersections.disconnect();
      // The tracker itself survives: this is only a swap between the live-feed and window
      // scrollers. It is disposed by the per-channel effect above.
    };
  }, [channelId, scroller, ready]);

  return readThrough;
}
