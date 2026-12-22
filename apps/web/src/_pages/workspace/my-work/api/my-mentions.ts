import { useEffect } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { ListMyMentionsResponse } from '@app/contracts';
import { getMentionListMineQueryKey, hasApiStatus, mentionListMine } from '@/shared/api';

/** Whether the server refused to show the workspace: it is gone or closed to the user. */
export function isRefusal(error: unknown): boolean {
  return hasApiStatus(error, 404) || hasApiStatus(error, 403);
}

/**
 * The messages of the workspace that mention the caller, newest first, page by page (UL-311). No
 * live updates of new mentions: the list is read when the page opens and again on focus, like any
 * query. A lost channel or project takes its rows at once (`entities/channel`, access events).
 *
 * A refusal drops the loaded pages, as for the tasks above them (UL-817): otherwise a later failure
 * of another kind would replace the refusal and bring the messages back on screen, although no
 * answer since has said that the caller may still read them.
 */
export function useMyMentions(slug: string) {
  const queryClient = useQueryClient();
  const mentions = useInfiniteQuery({
    queryKey: getMentionListMineQueryKey(slug),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      mentionListMine(slug, pageParam === undefined ? {} : { cursor: pageParam }, {
        signal,
      }) as Promise<ListMyMentionsResponse>,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

  const holdsRefusedData = mentions.data !== undefined && isRefusal(mentions.error);
  useEffect(() => {
    if (!holdsRefusedData) return;
    const query = queryClient.getQueryCache().find({ queryKey: getMentionListMineQueryKey(slug) });
    // The render can be older than the query: data read since then stays.
    if (query && isRefusal(query.state.error)) query.setState({ data: undefined });
  }, [holdsRefusedData, queryClient, slug]);

  return mentions;
}
