import { useQueryClient } from '@tanstack/react-query';
import {
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListMembersQueryKey,
  useWorkspaceChangeMemberRole,
} from '@/shared/api';

/**
 * PATCH /api/workspaces/:slug/members/:userId/role (UL-151). The member list and the workspace
 * details (the viewer's own `role`, which decides who gets the dropdown) are invalidated when
 * the request settles, not only on success: a 409 (someone changed the row first), 403 or 404
 * means what is on screen is stale, and the refetch shows what the server holds (the
 * invite-revoke convention). Callers pass { slug, userId, data } to mutate.
 */
export function useChangeMemberRole(workspaceSlug: string) {
  const queryClient = useQueryClient();
  return useWorkspaceChangeMemberRole({
    mutation: {
      onSettled: () =>
        Promise.all([
          queryClient.invalidateQueries({
            queryKey: getWorkspaceListMembersQueryKey(workspaceSlug),
          }),
          queryClient.invalidateQueries({
            queryKey: getWorkspaceGetBySlugQueryKey(workspaceSlug),
          }),
        ]),
    },
  });
}
