import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { channelMarkRead, messagesList } from '@/shared/api';
import { applyChannelRead, refetchLoadingUnreadLists } from '../model/unread-cache';

/**
 * Sends a read mark (`POST /channels/:id/read`, UL-229) and writes the stored state into the
 * cached sidebar lists. When to call it is the channel view's business (`useMarkRead`, UL-231), and so is
 * what to do when it fails: the returned promise rejects. The returned function is stable. A plain request, not a mutation: its state is of no
 * interest to the feed, and subscribing to it would re-render the whole feed on every mark.
 */
export function useSendChannelRead(): (channelId: string, seq: string) => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(
    async (channelId: string, seq: string) => {
      const state = await channelMarkRead(channelId, { seq });
      applyChannelRead(queryClient, state);
      refetchLoadingUnreadLists(queryClient);
    },
    [queryClient],
  );
}

/**
 * Marks the whole channel read at its newest message (UL-788). The seq is read fresh instead of
 * trusting a feed cache that may be an evicted history window; a message that arrives after that
 * read keeps its own newer seq and correctly stays unread. Used for the explicit "mark all read"
 * action, so the two requests are one user action rather than background read tracking.
 */
export function useMarkChannelEndRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (channelId: string) => {
      const page = await messagesList(channelId, { limit: '1' });
      const newest = page.messages.at(-1);
      if (!newest) throw new Error('Cannot mark an empty channel read');
      const state = await channelMarkRead(channelId, { seq: newest.seq });
      applyChannelRead(queryClient, state);
      refetchLoadingUnreadLists(queryClient);
      return state;
    },
  });
}
