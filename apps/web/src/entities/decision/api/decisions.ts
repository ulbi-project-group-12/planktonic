import { useQueryClient } from '@tanstack/react-query';
import {
  getDecisionGetByIdQueryKey,
  getDecisionListQueryKey,
  useDecisionCreate,
  useDecisionList,
} from '@/shared/api';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const decisionKeys = {
  list: getDecisionListQueryKey,
  detail: getDecisionGetByIdQueryKey,
};

/** The project's decision log, newest first (UL-377). */
export function useDecisions(slug: string, key: string) {
  return useDecisionList(slug, key);
}

/**
 * Save a decision in a project chosen at submit time: the mutation variables carry the project,
 * and exactly that project's list is invalidated, so the tab shows the decision on its next visit.
 */
export function useSaveDecision(slug: string) {
  const queryClient = useQueryClient();
  return useDecisionCreate({
    mutation: {
      onSuccess: (_decision, variables) =>
        queryClient.invalidateQueries({ queryKey: getDecisionListQueryKey(slug, variables.key) }),
    },
  });
}
