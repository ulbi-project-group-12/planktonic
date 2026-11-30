import { useQueryClient } from '@tanstack/react-query';
import { getWorkspaceListMembersQueryKey, useWorkspaceChangeMemberRole } from '@/shared/api';

/**
 * PATCH /api/workspaces/:slug/members/:userId/role (UL-151). The member list is invalidated
 * when the request settles, not only on success: a 409 (someone changed the row first), 403
 * or 404 means the roster on screen is stale, and the refetch shows what the server holds
 * (the invite-revoke convention). Callers pass { slug, userId, data } to mutate.
 */
export function useChangeMemberRole(workspaceSlug: string) {
  const queryClient = useQueryClient();
  return useWorkspaceChangeMemberRole({
    mutation: {
      onSettled: () =>
        queryClient.invalidateQueries({
          queryKey: getWorkspaceListMembersQueryKey(workspaceSlug),
        }),
    },
  });
}
