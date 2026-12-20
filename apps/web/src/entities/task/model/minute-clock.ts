'use client';

import { useSyncExternalStore } from 'react';

const MINUTE = 60_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/** One interval for the whole tab, started by the first subscriber and stopped by the last. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => {
    for (const notify of listeners) notify();
  }, MINUTE);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * Something that depends on the current time, re-checked once a minute on one shared clock
 * (UL-816): a board of a thousand cards runs one timer, not a thousand. `select` must return a
 * primitive (for example «is it overdue»): a component re-renders only when that value changes,
 * not on every tick. `serverNow` is the moment the page was rendered with (next-intl `useNow()`),
 * so hydration sees the same value as the server.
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
