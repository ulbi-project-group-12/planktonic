import { useInfiniteQuery } from '@tanstack/react-query';
import { getTaskListEventsQueryKey, taskListEvents } from '@/shared/api';

/**
 * The history of a task (UL-282), newest first, one page per `nextCursor`. The query key is the
 * generated one without params, so `invalidateQueries({ queryKey: taskKeys.events(...) })` after
 * an edit refetches every loaded page.
 */
export function useTaskEvents(slug: string, key: string, taskKey: string) {
  return useInfiniteQuery({
    queryKey: getTaskListEventsQueryKey(slug, key, taskKey),
    queryFn: ({ pageParam, signal }) =>
      taskListEvents(slug, key, taskKey, pageParam === null ? {} : { beforeId: pageParam }, {
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
}
