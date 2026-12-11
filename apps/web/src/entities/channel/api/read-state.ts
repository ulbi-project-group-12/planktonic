import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { channelMarkRead } from '@/shared/api';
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
