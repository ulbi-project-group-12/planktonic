'use client';

import { useCallback, useSyncExternalStore } from 'react';

/** Whole seconds until `at`, checked once a second; `0` when it is past or `null`. */
export function useSecondsUntil(at: number | null): number {
  const subscribe = useCallback(
    (onTick: () => void) => {
      if (at === null) return () => undefined;
      const timer = setInterval(() => {
        onTick();
        if (Date.now() >= at) clearInterval(timer);
      }, 1000);
      return () => {
        clearInterval(timer);
      };
    },
    [at],
  );
  return useSyncExternalStore(
    subscribe,
    () => (at === null ? 0 : Math.max(0, Math.ceil((at - Date.now()) / 1000))),
    () => 0,
  );
}
