'use client';

import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { onUnconfirmedChange, type UnconfirmedState, unconfirmedState } from './unconfirmed-data';

/** Why the cached data of this query must not be on screen now, or `null` when it may be (UL-1120). */
export function useUnconfirmedState(queryKey: QueryKey): UnconfirmedState | null {
  const queryClient = useQueryClient();
  return useSyncExternalStore(
    onUnconfirmedChange,
    () => unconfirmedState(queryClient, queryKey),
    () => null,
  );
}
