import {
  type ListProjectsResponse,
  type ProjectDetailsResponse,
  type ProjectResponse,
  ProjectVersionConflictResponseSchema,
} from '@app/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  assertSessionStamp,
  getProjectGetByKeyQueryKey,
  getProjectListQueryKey,
  getSessionStamp,
  hasApiStatus,
  isApiError,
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
export type ProjectTexts = Pick<ProjectResponse, 'name' | 'description'>;

export interface ProjectTextsChange {
  /** Only the texts the person has changed. */
  changes: Partial<ProjectTexts>;
  /** The stored texts that the person has seen or sent for each of them: these are replaced unasked. */
  known: Partial<Record<keyof ProjectTexts, string[]>>;
}

/** Somebody else has changed the same text meanwhile. Nothing was saved: `stored` is what is there. */
export class ProjectTextsConflictError extends Error {
  readonly stored: ProjectTexts;

  constructor(stored: ProjectTexts) {
    super('The project has been changed by someone else');
    this.name = 'ProjectTextsConflictError';
    this.stored = stored;
  }
}

/** The stored project that a conflict answer carries, or `undefined` for any other failure. */
function conflictProject(error: unknown): ProjectResponse | undefined {
  if (!isApiError(error) || error.status !== 409) return undefined;
  return ProjectVersionConflictResponseSchema.safeParse(error.body).data?.project;
}

/**
 * Saves the changed texts of a project, and only those (UL-1127). The api compares what is stored
 * with what the person has seen and writes in one step (UL-1129), so nothing is read before. Its
 * refusal carries the stored texts.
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
    mutationFn: async ({ changes, known }: ProjectTextsChange): Promise<ProjectTexts> => {
      const session = getSessionStamp();
      try {
        return await projectUpdate(slug, key, { ...changes, expected: known });
      } catch (error) {
        const stored = conflictProject(error);
        if (!stored) throw error;
        // The texts are not for the next person.
        assertSessionStamp(session);
        throw new ProjectTextsConflictError(stored);
      }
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
      if (error instanceof ProjectTextsConflictError) {
        show(error.stored);
        // A read on its way may have been answered before the colleague's change.
        void refresh();
      } else if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) {
        await refresh();
      }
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
