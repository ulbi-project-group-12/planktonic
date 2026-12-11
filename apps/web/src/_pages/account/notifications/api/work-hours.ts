import { useQueryClient } from '@tanstack/react-query';
import {
  getSessionGeneration,
  getWorkHoursGetQueryKey,
  useWorkHoursGet,
  useWorkHoursSet,
} from '@/shared/api';

/** GET /api/users/me/work-hours (UL-352). */
export function useWorkHours() {
  return useWorkHoursGet();
}

/**
 * PUT /api/users/me/work-hours and the cache. An answer that arrives after sign-out (or a sign-in
 * as someone else) is the previous account's and is dropped.
 */
export function useSaveWorkHours() {
  const queryClient = useQueryClient();
  return useWorkHoursSet({
    mutation: {
      onMutate: () => ({ generation: getSessionGeneration() }),
      onSuccess: async (saved, _variables, sent) => {
        if (sent.generation !== getSessionGeneration()) return;
        const queryKey = getWorkHoursGetQueryKey();
        await queryClient.cancelQueries({ queryKey });
        if (sent.generation !== getSessionGeneration()) return;
        queryClient.setQueryData(queryKey, saved);
      },
    },
  });
}
