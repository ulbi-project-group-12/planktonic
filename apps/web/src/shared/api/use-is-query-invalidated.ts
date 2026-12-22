'use client';

import { hashKey, notifyManager, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';

/**
 * Whether what is cached under this key waits for the server to confirm it: the query was
 * invalidated, or its last read failed, and no read has succeeded since. A plain refetch (the
 * window's focus) does not count.
 *
 * For the "there is nothing here" texts (UL-854): a list that lost its rows by hand is empty before
 * anybody has said so.
 */
export function useIsQueryInvalidated(queryKey: QueryKey): boolean {
  const cache = useQueryClient().getQueryCache();
  const queryHash = hashKey(queryKey);
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => cache.subscribe(notifyManager.batchCalls(onChange)),
      [cache],
    ),
    () => cache.get(queryHash)?.state.isInvalidated ?? false,
    () => false,
  );
}
