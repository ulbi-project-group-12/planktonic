'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { RATE_LIMITED_CODE } from '@app/contracts';
import { getApiErrorCode, isApiError } from '@/shared/api';

/** The end of a wait on two clocks; over as soon as either says so. */
export interface RateLimitWait {
  /** `Date.now()` goes on while the computer sleeps, but can be set back. */
  wallEnd: number;
  /** `performance.now()` is never set back, but may stand still while the computer sleeps. */
  monotonicEnd: number;
}

export function startRateLimitWait(ms: number): RateLimitWait {
  return { wallEnd: Date.now() + ms, monotonicEnd: performance.now() + ms };
}

/** How long a `429` asks to wait, in its body; `0` for any other failure. */
export function retryAfterMs(error: unknown): number {
  if (!isApiError(error) || error.status !== 429) return 0;
  const wait = (error.body as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs;
  return typeof wait === 'number' && wait > 0 ? wait : 0;
}

/** When the per-user limit lets the next question through; the day limits have their own texts. */
export function rateLimitWait(error: unknown): RateLimitWait | null {
  const wait = retryAfterMs(error);
  if (wait === 0 || getApiErrorCode(error)?.code !== RATE_LIMITED_CODE) return null;
  return startRateLimitWait(wait);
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
