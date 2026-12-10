'use client';

import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ChannelSavedMessageIdsResponse } from '@app/contracts';
import {
  getSavedMessageListInChannelQueryKey,
  savedMessageListInChannel,
  savedMessageRemove,
  savedMessageSave,
} from '@/shared/api';

/**
 * Personal saved messages (UL-250): which messages of the open channel the user saved, and the
 * save / remove toggle. The mark is the user's own, so nothing about it arrives over the socket;
 * the ids refetch on focus like any query, which covers a save made in another tab.
 */

const EMPTY: ReadonlySet<string> = new Set();

/** The ids of the channel's messages the user saved; empty while loading or on an error. */
export function useSavedMessageIds(channelId: string): ReadonlySet<string> {
  const query = useQuery({
    queryKey: getSavedMessageListInChannelQueryKey(channelId),
    queryFn: ({ signal }) =>
      savedMessageListInChannel(channelId, { signal }) as Promise<ChannelSavedMessageIdsResponse>,
  });
  const ids = query.data?.messageIds;
  return useMemo(() => (ids ? new Set(ids) : EMPTY), [ids]);
}

function setSaved(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  saved: boolean,
): void {
  queryClient.setQueryData<ChannelSavedMessageIdsResponse>(
    getSavedMessageListInChannelQueryKey(channelId),
    (current) => {
      const ids = (current?.messageIds ?? []).filter((id) => id !== messageId);
      return { messageIds: saved ? [messageId, ...ids] : ids };
    },
  );
}

export interface SaveToggle {
  channelId: string;
  messageId: string;
  saved: boolean;
}

/**
 * Saves or removes a message. The mark flips at once and rolls back if the request fails; the
 * channel's ids and the workspace's "Saved" list are refetched after either outcome.
 */
export function useToggleSavedMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ channelId, messageId, saved }: SaveToggle) =>
      saved ? savedMessageSave(channelId, messageId) : savedMessageRemove(channelId, messageId),
    onMutate: async ({ channelId, messageId, saved }: SaveToggle) => {
      const queryKey = getSavedMessageListInChannelQueryKey(channelId);
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ChannelSavedMessageIdsResponse>(queryKey);
      // Without a cached list (the channel was never opened, e.g. "Remove" on the Saved page)
      // there is nothing to flip: writing one would claim the channel has no other saves.
      if (previous !== undefined) setSaved(queryClient, channelId, messageId, saved);
      return { previous };
    },
    onError: (_error, { channelId }, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(getSavedMessageListInChannelQueryKey(channelId), context.previous);
      }
    },
    onSettled: (_data, _error, { channelId }) => {
      void queryClient.invalidateQueries({
        queryKey: getSavedMessageListInChannelQueryKey(channelId),
      });
      // Every workspace's list: the key starts with the path, which names the workspace slug.
      void queryClient.invalidateQueries({
        predicate: (query) =>
          typeof query.queryKey[0] === 'string' && query.queryKey[0].endsWith('/saved-messages'),
      });
    },
  });
}
