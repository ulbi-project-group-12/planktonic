import { useQueryClient } from '@tanstack/react-query';
import {
  type DndGet200,
  getDndGetQueryKey,
  getSessionGeneration,
  useDndClear,
  useDndGet,
  useDndSet,
} from '@/shared/api';

/** GET /api/users/me/dnd: when "do not disturb" ends, or null (UL-351). */
export function useDndStatus() {
  return useDndGet({ query: { staleTime: 60_000 } });
}

/**
 * Writes the answer of PUT / DELETE into the status cache. An answer that arrives after sign-out
 * (or a sign-in as someone else) is the previous account's and is dropped.
 */
function useStoreStatus() {
  const queryClient = useQueryClient();
  return {
    onMutate: () => ({ generation: getSessionGeneration() }),
    onSuccess: async (
      status: DndGet200,
      _variables: unknown,
      sent: { generation: number } | undefined,
    ) => {
      if (sent?.generation !== getSessionGeneration()) return;
      const queryKey = getDndGetQueryKey();
      // A GET in flight would land after this and overwrite the new status.
      await queryClient.cancelQueries({ queryKey });
      if (sent.generation !== getSessionGeneration()) return;
      queryClient.setQueryData(queryKey, status);
    },
  };
}

/** PUT /api/users/me/dnd: switch on for a preset or until a moment. */
export function useSetDnd() {
  return useDndSet({ mutation: useStoreStatus() });
}

/** DELETE /api/users/me/dnd: switch off. */
export function useClearDnd() {
  return useDndClear({ mutation: useStoreStatus() });
}
