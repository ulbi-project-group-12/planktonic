import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { ListTaskEventsResponse } from '@app/contracts';
import { getTaskListEventsQueryKey, taskListEvents } from '@/shared/api';

/** The same rows without their pull requests (UL-329), for when the right to them is in doubt. */
export function withoutPullRequests<T extends InfiniteData<ListTaskEventsResponse>>(
  history: T | undefined,
): T | undefined {
  return (
    history && {
      ...history,
      pages: history.pages.map((page) => ({
        ...page,
        events: page.events.map((event) =>
          event.pullRequest ? { ...event, pullRequest: null } : event,
        ),
      })),
    }
  );
}

/**
 * The history of a task (UL-282), newest first, one page per `nextCursor`. The query key is the
 * generated one without params, so `invalidateQueries({ queryKey: taskKeys.events(...) })` after
 * an edit refetches every loaded page.
 *
 * A failed read keeps the rows and takes their pull requests out, as the pull request block hides
 * its list (UL-333): the right to them may be what was lost, say while the tab was offline.
 */
export function useTaskEvents(slug: string, key: string, taskKey: string) {
  const queryClient = useQueryClient();
  const queryKey = getTaskListEventsQueryKey(slug, key, taskKey);
  return useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      const query = pageParam === null ? {} : { beforeId: pageParam };
      try {
        return await taskListEvents(slug, key, taskKey, query, { signal });
      } catch (error) {
        // Only the last attempt counts, as for the block, which hides its list once the query is
        // in error. A cancelled read says nothing.
        const retry = queryClient.getDefaultOptions().queries?.retry;
        const failures = queryClient.getQueryState(queryKey)?.fetchFailureCount ?? 0;
        const isRepeated = typeof retry === 'function' && retry(failures, error as Error);
        if (!signal.aborted && !isRepeated) {
          queryClient.setQueryData<InfiniteData<ListTaskEventsResponse>>(
            queryKey,
            withoutPullRequests,
          );
        }
        throw error;
      }
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    // Edits can happen elsewhere (the board, another tab) while the card is closed: reopening it
    // always revalidates instead of trusting the global 30 s freshness.
    staleTime: 0,
  });
}
