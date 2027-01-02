'use client';

import {
  hashKey,
  notifyManager,
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { onUnconfirmedChange, unconfirmedState } from './unconfirmed-data';

/** What a part of a page shows in place of data that no read has confirmed since a reconnect. */
export interface Unconfirmed {
  /** The data is off the screen, and nothing is sent to the place it is of. */
  isHidden: boolean;
  /** A read has failed since, and none has succeeded. */
  isFailed: boolean;
  isReading: boolean;
  retry: () => void;
}

/** Asks anew for those of the queries that are held back, and gives up their reads under way. */
export function rereadUnconfirmed(queryClient: QueryClient, queryKeys: readonly QueryKey[]): void {
  for (const queryKey of queryKeys) {
    if (unconfirmedState(queryClient, queryKey) === null) continue;
    // It cancels the read under way, so there is never more than one.
    void queryClient.refetchQueries({ queryKey, exact: true });
  }
}

/** One part of a page over all the queries it is made of: it waits for each of them (UL-1120). */
export function useUnconfirmed(queryKeys: readonly QueryKey[]): Unconfirmed {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stops = [
        onUnconfirmedChange(onChange),
        queryClient.getQueryCache().subscribe(notifyManager.batchCalls(onChange)),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
    [queryClient],
  );
  // A string, so that the same state is the same snapshot.
  const now = useSyncExternalStore(
    subscribe,
    () => {
      const held = queryKeys.flatMap((queryKey) => {
        const state = unconfirmedState(queryClient, queryKey);
        const query = queryClient.getQueryCache().get(hashKey(queryKey));
        return state === null
          ? []
          : [{ state, isReading: query?.state.fetchStatus === 'fetching' }];
      });
      return [
        held.length > 0 && 'hidden',
        held.some(({ state }) => state === 'failed') && 'failed',
        held.some(({ isReading }) => isReading) && 'reading',
      ]
        .filter(Boolean)
        .join(' ');
    },
    () => '',
  );
  return {
    isHidden: now.includes('hidden'),
    isFailed: now.includes('failed'),
    isReading: now.includes('reading'),
    retry: () => {
      rereadUnconfirmed(queryClient, queryKeys);
    },
  };
}
