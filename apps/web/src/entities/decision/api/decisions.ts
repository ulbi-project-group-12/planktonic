import { useQueryClient } from '@tanstack/react-query';
import {
  getDecisionGetByIdQueryKey,
  getDecisionListQueryKey,
  getSessionStamp,
  useDecisionCreate,
  useDecisionList,
  useDecisionSupersede,
} from '@/shared/api';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const decisionKeys = {
  list: getDecisionListQueryKey,
  detail: getDecisionGetByIdQueryKey,
};

/**
 * The project's decision log, newest first (UL-377). Read again on every visit: the reader may have
 * lost a source's channel while the page was closed, and nothing tells a closed list (UL-873).
 */
export function useDecisions(slug: string, key: string) {
  return useDecisionList(slug, key, { query: { refetchOnMount: 'always' } });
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

/**
 * Replace a decision with a new one (UL-379). The list is read again after a refusal too: a 409
 * means that somebody was faster, and after a lost answer the replacement may exist. Not awaited:
 * the window need not wait for the list. An answer of an ended session touches nothing.
 *
 * `always`: by default React Query holds a mutation back while the browser is offline and sends it
 * after the reconnect, and the window, which stays open until the answer, would be stuck with the
 * typed text. This way the request fails at once.
 */
export function useSupersedeDecision(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useDecisionSupersede({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSettled: (_decision, _error, _variables, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        void queryClient.invalidateQueries({ queryKey: getDecisionListQueryKey(slug, key) });
      },
    },
  });
}
