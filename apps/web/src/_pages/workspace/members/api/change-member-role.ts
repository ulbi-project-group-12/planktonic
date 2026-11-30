import { useQueryClient } from '@tanstack/react-query';
import { getWorkspaceListMembersQueryKey, useWorkspaceChangeMemberRole } from '@/shared/api';

/**
 * PATCH /api/workspaces/:slug/members/:userId/role (UL-151). On success the member list is
 * invalidated — the next fetch returns the updated row (the invite-revoke convention).
 * Callers pass { slug, userId, data } to mutate — the generated mutation signature.
 */
export function useChangeMemberRole(workspaceSlug: string) {
  const queryClient = useQueryClient();
  return useWorkspaceChangeMemberRole({
    mutation: {
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: getWorkspaceListMembersQueryKey(workspaceSlug),
        }),
    },
  });
}
