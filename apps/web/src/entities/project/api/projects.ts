import type { ListProjectsResponse, ProjectDetailsResponse } from '@app/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  getProjectGetByKeyQueryKey,
  getProjectListQueryKey,
  hasApiStatus,
  useProjectCreate,
  useProjectGetByKey,
  useProjectList,
  useProjectUpdate,
} from '@/shared/api';

/** Generated query keys (UL-146), under the entity's names for cache work outside hooks. */
export const projectKeys = {
  list: getProjectListQueryKey,
  detail: getProjectGetByKeyQueryKey,
};

export function useProjects(slug: string) {
  return useProjectList(slug);
}

/**
 * The same list as far as the page already has it, without a request of its own: for a hint on a
 * page whose sidebar loads the projects anyway.
 */
export function useLoadedProjects(slug: string) {
  return useProjectList(slug, { query: { enabled: false } }).data;
}

export function useProject(slug: string, key: string, refetchOnMount?: 'always') {
  return useProjectGetByKey(slug, key, { query: { refetchOnMount } });
}

export function useUpdateProject(slug: string, key: string) {
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: projectKeys.detail(slug, key) }),
      queryClient.invalidateQueries({ queryKey: projectKeys.list(slug) }),
    ]);
  return useProjectUpdate({
    mutation: {
      // The saved project goes straight into both caches, so the project page and the sidebar
      // show it at once; the refetch then runs in the background. Not awaited on purpose: the
      // caller's onSuccess (navigation) must run while the edit form is still mounted, even if
      // the refetch would take the edit right away.
      onSuccess: (saved) => {
        queryClient.setQueryData<ProjectDetailsResponse>(
          projectKeys.detail(slug, key),
          (cached) => cached && { ...cached, name: saved.name, description: saved.description },
        );
        queryClient.setQueryData<ListProjectsResponse>(projectKeys.list(slug), (cached) =>
          cached?.map((project) =>
            project.id === saved.id
              ? { ...project, name: saved.name, description: saved.description }
              : project,
          ),
        );
        void refresh();
      },
      // A 403 or 404 means the role or the project changed since the page loaded: drop the
      // cached `canEditProject` so the project page stops offering the edit action.
      onError: async (error) => {
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) await refresh();
      },
    },
  });
}

/**
 * A created project joins the list through invalidation (the workspace-create convention):
 * the next fetch returns it, so the sidebar updates without setQueryData juggling.
 * Callers pass { slug, data } to mutate — the generated mutation signature.
 */
export function useCreateProject(slug: string) {
  const queryClient = useQueryClient();
  return useProjectCreate({
    mutation: {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getProjectListQueryKey(slug) }),
    },
  });
}
