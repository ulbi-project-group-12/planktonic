import type {
  ListProjectsResponse,
  ProjectDetailsResponse,
  UpdateProjectRequest,
} from '@app/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  assertSessionStamp,
  getProjectGetByKeyQueryKey,
  getProjectListQueryKey,
  getSessionStamp,
  hasApiStatus,
  projectGetByKey,
  projectUpdate,
  useProjectCreate,
  useProjectGetByKey,
  useProjectList,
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

/** The texts of a project that its settings change. */
export type ProjectTexts = UpdateProjectRequest;

export interface ProjectTextsChange {
  /** Only the texts the person has changed. */
  changes: Partial<ProjectTexts>;
  /** The stored texts that the person has seen or sent for each of them: these are replaced unasked. */
  known: Partial<Record<keyof ProjectTexts, readonly string[]>>;
  /** Called right before the write is sent: a failure after it may have stored the texts. */
  onSend?: () => void;
}

/** Somebody else has changed the same text meanwhile. Nothing was sent: `stored` is what is there. */
export class ProjectTextsConflictError extends Error {
  readonly stored: ProjectTexts;

  constructor(stored: ProjectTexts) {
    super('The project has been changed by someone else');
    this.name = 'ProjectTextsConflictError';
    this.stored = stored;
  }
}

/**
 * Saves the changed texts of a project (UL-1127). The api takes both texts and no version, and tells
 * nobody of a change. So the project is read right before: a text the person has not changed goes as
 * it is stored now, and one that both have changed goes only over the value the person has seen. What
 * a colleague saves between that read and the write is still replaced: only the api could tell.
 */
export function useUpdateProject(slug: string, key: string) {
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: projectKeys.detail(slug, key) }),
      queryClient.invalidateQueries({ queryKey: projectKeys.list(slug) }),
    ]);
  // The project goes straight into both caches, so the project page and the sidebar show it at
  // once; the refetch then runs in the background.
  const show = ({ name, description }: ProjectTexts) => {
    queryClient.setQueryData<ProjectDetailsResponse>(
      projectKeys.detail(slug, key),
      (cached) => cached && { ...cached, name, description },
    );
    queryClient.setQueryData<ListProjectsResponse>(projectKeys.list(slug), (cached) =>
      cached?.map((project) => (project.key === key ? { ...project, name, description } : project)),
    );
  };
  return useMutation({
    mutationFn: async ({ changes, known, onSend }: ProjectTextsChange): Promise<ProjectTexts> => {
      const session = getSessionStamp();
      const stored = await projectGetByKey(slug, key);
      assertSessionStamp(session);
      const changed = (['name', 'description'] as const).filter(
        (text) => changes[text] !== undefined && changes[text] !== stored[text],
      );
      // Nothing is left to change: the answer of an earlier save was lost.
      if (changed.length === 0) return stored;
      if (changed.some((text) => !known[text]?.includes(stored[text]))) {
        show(stored);
        throw new ProjectTextsConflictError(stored);
      }
      const { name, description } = { ...stored, ...changes };
      onSend?.();
      return projectUpdate(slug, key, { name, description });
    },
    onMutate: () => ({ session: getSessionStamp() }),
    // Not awaited on purpose: the caller's onSuccess (navigation) must run while the edit form is
    // still mounted, even if the refetch would take the edit right away.
    onSuccess: (saved, _variables, sent) => {
      if (sent.session !== getSessionStamp()) return;
      show(saved);
      void refresh();
    },
    // A 403 or 404 means the role or the project changed since the page loaded: drop the
    // cached `canEditProject` so the project page stops offering the edit action.
    onError: async (error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      // A read on its way may have been answered before the colleague's change.
      if (error instanceof ProjectTextsConflictError) void refresh();
      else if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) await refresh();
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
