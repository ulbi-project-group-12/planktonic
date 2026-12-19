import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { channelMarkRead, getSessionGeneration, messagesList } from '@/shared/api';
import {
  applyChannelRead,
  isUnreadListKey,
  newestLiveForeign,
  refetchLoadingUnreadLists,
  signedInUserId,
} from '../model/unread-cache';

/**
 * Sends a mark and writes the stored state into the cached lists. A message that arrived while the
 * mark was under way may or may not be in the reply's count, so the lists are loaded again then. The
 * reply to a user who has signed out meanwhile says nothing about the next one's lists.
 */
async function markRead(queryClient: QueryClient, channelId: string, seq: string) {
  const reader = signedInUserId(queryClient);
  const before = newestLiveForeign(queryClient, channelId);
  const state = await channelMarkRead(channelId, { seq });
  if (signedInUserId(queryClient) !== reader) {
    void queryClient.invalidateQueries({ predicate: (query) => isUnreadListKey(query.queryKey) });
    return state;
  }
  const newest = newestLiveForeign(queryClient, channelId);
  applyChannelRead(queryClient, state);
  if (newest > before && newest > BigInt(state.lastReadSeq)) {
    void queryClient.invalidateQueries({ predicate: (query) => isUnreadListKey(query.queryKey) });
  } else {
    refetchLoadingUnreadLists(queryClient);
  }
  return state;
}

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
      await markRead(queryClient, channelId, seq);
    },
    [queryClient],
  );
}

/**
 * Marks the whole channel read at its newest message (UL-788). The seq is read fresh instead of
 * trusting a feed cache that may be an evicted history window; a message that arrives after that
 * read keeps its own newer seq and correctly stays unread. Used for the explicit "mark all read"
 * action, so the two requests are one user action rather than background read tracking. They belong
 * to one session: nothing is marked for whoever signed in between them.
 */
export function useMarkChannelEndRead() {
  const queryClient = useQueryClient();
  return useMutation({
    // Offline it fails at once. Paused, it would choose the newest message only when the network is
    // back, and mark what arrived after the press.
    networkMode: 'always',
    mutationFn: async (channelId: string) => {
      const generation = getSessionGeneration();
      const page = await messagesList(channelId, { limit: '1' });
      if (getSessionGeneration() !== generation) {
        throw new Error('The session that asked for the mark has ended');
      }
      const newest = page.messages.at(-1);
      if (!newest) throw new Error('Cannot mark an empty channel read');
      return markRead(queryClient, channelId, newest.seq);
    },
  });
}
