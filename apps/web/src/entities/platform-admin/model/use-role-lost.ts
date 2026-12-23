'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { getAdminModeQueryKey } from '@/shared/api';

/**
 * A platform route that answered 404 for no record of its own means the role was taken away: the
 * mode probe is asked again, and the gate then shows the ordinary not-found page.
 */
export function useRoleLost(lost: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!lost) return;
    void queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() });
  }, [lost, queryClient]);
}
