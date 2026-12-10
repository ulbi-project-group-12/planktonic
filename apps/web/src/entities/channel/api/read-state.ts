import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { channelMarkRead } from '@/shared/api';
import { applyChannelRead, isUnreadListKey } from '../model/unread-cache';

/**
 * Sends a read mark (`POST /channels/:id/read`, UL-229) and writes the stored state into the
 * cached sidebar lists. When to call it is the `mark-read` feature's business (UL-231). A failed
 * mark is not retried: the next one carries a higher or equal seq, and the server keeps the
 * highest. The returned function is stable. A plain request, not a mutation: its state is of no
 * interest to the feed, and subscribing to it would re-render the whole feed on every mark.
 */
export function useSendChannelRead(): (channelId: string, seq: string) => void {
  const queryClient = useQueryClient();
  return useCallback(
    (channelId: string, seq: string) => {
      channelMarkRead(channelId, { seq }).then(
        (state) => {
          applyChannelRead(queryClient, state);
          // A list still loading was computed before this mark and would bring the badge back:
          // drop that answer and load the list again.
          void queryClient.invalidateQueries({
            predicate: (query) =>
              isUnreadListKey(query.queryKey) && query.state.fetchStatus === 'fetching',
          });
        },
        () => undefined,
      );
    },
    [queryClient],
  );
}
