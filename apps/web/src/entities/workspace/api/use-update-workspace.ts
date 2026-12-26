import type { ListWorkspacesResponse, WorkspaceDetailsResponse } from '@app/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListQueryKey,
  getSessionStamp,
  useWorkspaceUpdate,
} from '@/shared/api';

/**
 * Renames the workspace (UL-747). The saved name goes straight into both caches — the workspace
 * details and the list the switcher and /workspaces read — so they show it at once; the refetch
 * then runs in the background. Not awaited on purpose: the caller's onSuccess must run while
 * the form is still mounted, even if the refetch answers right away. An answer that arrives after
 * sign-out (or a sign-in as someone else) does not touch the caches.
 */
export function useUpdateWorkspace(slug: string) {
  const queryClient = useQueryClient();
  const queryKeys = [getWorkspaceGetBySlugQueryKey(slug), getWorkspaceListQueryKey()];
  const refresh = () =>
    Promise.all(queryKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  return useWorkspaceUpdate({
    mutation: {
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (saved, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        // A read in flight may carry the old name and would land after this write.
        await Promise.all(queryKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData<WorkspaceDetailsResponse>(
          getWorkspaceGetBySlugQueryKey(slug),
          (cached) => cached && { ...cached, name: saved.name },
        );
        queryClient.setQueryData<ListWorkspacesResponse>(getWorkspaceListQueryKey(), (cached) =>
          cached?.map((workspace) =>
            workspace.id === saved.id ? { ...workspace, name: saved.name } : workspace,
          ),
        );
        void refresh();
      },
      // A 403 or 404 means the role or the workspace changed since the page loaded; without an
      // answer the name may have been saved. Either way the cached details may be stale.
      onError: (_error, _variables, sent) => {
        if (sent?.session === getSessionStamp()) void refresh();
      },
    },
  });
}
