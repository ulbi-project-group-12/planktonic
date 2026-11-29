import { useQueryClient } from '@tanstack/react-query';
import { getInviteListQueryKey, useInviteRevoke } from '@/shared/api';

export function useRevokeInvite(workspaceSlug: string) {
  const queryClient = useQueryClient();
  return useInviteRevoke({
    mutation: {
      onSettled: () =>
        queryClient.invalidateQueries({ queryKey: getInviteListQueryKey(workspaceSlug) }),
    },
  });
}
