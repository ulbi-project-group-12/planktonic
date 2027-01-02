'use client';

import { useCallback, useSyncExternalStore } from 'react';

/** The end of a wait on two clocks; over as soon as either says so. */
export interface RateLimitWait {
  /** `Date.now()` goes on while the computer sleeps, but can be set back. */
  wallEnd: number;
  /** `performance.now()` is never set back, but may stand still while the computer sleeps. */
  monotonicEnd: number;
  /** How long it was when it began: what a screen reader is told, once. */
  ms: number;
}

export function startRateLimitWait(ms: number): RateLimitWait {
  return { wallEnd: Date.now() + ms, monotonicEnd: performance.now() + ms, ms };
}

/** Never more than the wait began with. */
export function remainingWaitMs(wait: RateLimitWait): number {
  return Math.max(0, Math.min(wait.wallEnd - Date.now(), wait.monotonicEnd - performance.now()));
}

/** Whole seconds left, checked once a second; `0` when the wait is over or there is none. */
export function useSecondsLeft(wait: RateLimitWait | null): number {
  const subscribe = useCallback(
    (onTick: () => void) => {
      if (wait === null) return () => undefined;
      const timer = setInterval(() => {
        onTick();
        if (remainingWaitMs(wait) === 0) clearInterval(timer);
      }, 1000);
      return () => {
        clearInterval(timer);
      };
    },
    [wait],
  );
  return useSyncExternalStore(
    subscribe,
    () => (wait === null ? 0 : Math.ceil(remainingWaitMs(wait) / 1000)),
    () => 0,
  );
}
