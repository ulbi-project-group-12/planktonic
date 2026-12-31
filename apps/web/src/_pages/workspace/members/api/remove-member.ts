import { useQueryClient } from '@tanstack/react-query';
import {
  getSessionStamp,
  getWorkspaceGetBySlugQueryKey,
  useWorkspaceRemoveMember,
} from '@/shared/api';

/**
 * DELETE /api/workspaces/:slug/members/:userId (UL-1106). The person leaves every project and
 * channel of the workspace too, so each member list of it is read again, and so is the viewer's
 * role: after a refusal or a lost answer the lists on screen may be stale as well.
 */
export function useRemoveMember(workspaceSlug: string) {
  const queryClient = useQueryClient();
  const prefix = `${getWorkspaceGetBySlugQueryKey(workspaceSlug)[0]}/`;
  return useWorkspaceRemoveMember({
    mutation: {
      onMutate: () => ({ session: getSessionStamp() }),
      // Not awaited: the window closes on the answer, not after a slow refetch.
      onSettled: (_data, _error, _variables, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        void queryClient.invalidateQueries({
          queryKey: getWorkspaceGetBySlugQueryKey(workspaceSlug),
        });
        void queryClient.invalidateQueries({
          predicate: ({ queryKey: [path] }) =>
            typeof path === 'string' && path.startsWith(prefix) && path.endsWith('/members'),
        });
      },
    },
  });
}
