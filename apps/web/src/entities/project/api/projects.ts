import { useQueryClient } from '@tanstack/react-query';
import {
  getProjectGetByKeyQueryKey,
  getProjectListQueryKey,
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

export function useProject(slug: string, key: string, refetchOnMount?: 'always') {
  return useProjectGetByKey(slug, key, { query: { refetchOnMount } });
}

export function useUpdateProject(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useProjectUpdate({
    mutation: {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: projectKeys.detail(slug, key) }),
          queryClient.invalidateQueries({ queryKey: projectKeys.list(slug) }),
        ]);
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
