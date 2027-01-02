import { useInfiniteQuery } from '@tanstack/react-query';
import { SEARCH_QUERY_MAX_LENGTH } from '@app/contracts';
import {
  getSearchMessagesQueryKey,
  type SearchMessagesParams,
  searchMessages,
  useIsQueryInvalidated,
} from '@/shared/api';

/** Hits per page: enough to fill a screen, small enough for a fast first answer. */
export const SEARCH_RESULTS_PAGE_SIZE = 20;

/**
 * The query as the URL carries it, ready to send: trimmed, cut to the contract's length. An
 * empty result means "nothing to search yet".
 */
export function normalizeSearchQuery(raw: string | null | undefined): string {
  return (raw ?? '').trim().slice(0, SEARCH_QUERY_MAX_LENGTH);
}

/**
 * The pages of one message search in a workspace (UL-381), loaded on demand with the server's
 * `nextCursor`, narrowed by the filters (UL-364). Nothing is requested for an empty query or
 * while `enabled` is false. Any text is safe to send as it is: the
 * server hands it to `websearch_to_tsquery`, which never fails on syntax.
 *
 * `isUnconfirmed`: the shown pages wait for a new answer, for example because the hits of a lost
 * channel were taken out of them (`entities/channel`, access events).
 */
export function useMessageSearch(
  workspaceSlug: string,
  q: string,
  filters: Omit<SearchMessagesParams, 'q' | 'cursor' | 'limit' | 'replies'> = {},
  enabled = true,
) {
  const params: SearchMessagesParams = {
    q,
    limit: String(SEARCH_RESULTS_PAGE_SIZE),
    // Replies in threads too (UL-916): the API leaves them out unless asked.
    replies: 'true',
    ...filters,
  };
  const queryKey = getSearchMessagesQueryKey(workspaceSlug, params);
  const isUnconfirmed = useIsQueryInvalidated(queryKey);
  const search = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) =>
      searchMessages(
        workspaceSlug,
        pageParam === null ? params : { ...params, cursor: pageParam },
        { signal },
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: enabled && q !== '',
  });
  return { search, isUnconfirmed };
}
