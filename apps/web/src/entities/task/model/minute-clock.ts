'use client';

import { useSyncExternalStore } from 'react';

const MINUTE = 60_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function tick(): void {
  for (const notify of listeners) notify();
}

/** A hidden or sleeping tab delays its timers: tick as soon as the tab is shown again. */
function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') tick();
}

/**
 * One interval and one `visibilitychange` listener for the whole tab, added with the first
 * subscriber and removed with the last.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === undefined) {
    timer = setInterval(tick, MINUTE);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

/**
 * Something that depends on the current time, re-checked once a minute on one shared clock
 * (UL-816): a board of a thousand cards runs one timer, not a thousand. `select` must return a
 * primitive (for example «is it overdue»): a component re-renders only when that value changes,
 * not on every tick. `serverNow` is the snapshot for the server render and for hydration
 * (next-intl `useNow()`). The app's provider passes no `now`, so that is each side's own time: the
 * server's when it renders, the browser's when it hydrates. A deadline that passes in between
 * renders differently on the two sides; right after hydration the clock reads the current time.
 */
export function useMinuteClock<T extends boolean | number | string | null>(
  select: (now: Date) => T,
  serverNow: Date,
): T {
  return useSyncExternalStore(
    subscribe,
    () => select(new Date()),
    () => select(serverNow),
  );
}
