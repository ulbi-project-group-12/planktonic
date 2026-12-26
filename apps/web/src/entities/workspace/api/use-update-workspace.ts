import type { ListWorkspacesResponse, WorkspaceDetailsResponse } from '@app/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListQueryKey,
  hasApiStatus,
  useWorkspaceUpdate,
} from '@/shared/api';

/**
 * Renames the workspace (UL-747). The saved name goes straight into both caches — the workspace
 * details and the list the switcher and /workspaces read — so they show it at once; the refetch
 * then runs in the background. Not awaited on purpose: the caller's onSuccess must run while
 * the form is still mounted, even if the refetch answers right away.
 */
export function useUpdateWorkspace(slug: string) {
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(slug) }),
      queryClient.invalidateQueries({ queryKey: getWorkspaceListQueryKey() }),
    ]);
  return useWorkspaceUpdate({
    mutation: {
      onSuccess: (saved) => {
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
      // A 403 or 404 means the role or the workspace changed since the page loaded: drop the
      // cached details so the sidebar stops offering the settings link.
      onError: async (error) => {
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) await refresh();
      },
    },
  });
}
