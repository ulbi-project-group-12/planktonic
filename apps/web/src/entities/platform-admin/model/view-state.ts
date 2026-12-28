'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';

/** Under `/api/admin/`: a closed Admin Mode drops it with the rest of the admin data. */
const VIEW_KEY = '/api/admin/view';

/**
 * What the admin chose on a list (search, filters, sort, page), kept in memory so that coming back
 * from a card shows the same list from the cache. The search text may be an email: it is never put
 * into the address or into storage. The cache is emptied on sign-out.
 */
export function useAdminViewState<T extends object>(
  list: string,
  initial: (remembered: T | undefined) => T,
): [T, (patch: Partial<T>) => void] {
  const queryClient = useQueryClient();
  const [view, setView] = useState<T>(() => initial(queryClient.getQueryData<T>([VIEW_KEY, list])));

  useEffect(() => {
    queryClient.setQueryDefaults([VIEW_KEY], { gcTime: Infinity });
    queryClient.setQueryData<T>([VIEW_KEY, list], view);
  }, [list, queryClient, view]);

  const patch = useCallback((part: Partial<T>) => {
    setView((previous) => ({ ...previous, ...part }));
  }, []);

  return [view, patch];
}
