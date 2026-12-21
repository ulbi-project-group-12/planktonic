'use client';

import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ChannelSavedMessageIdsResponse } from '@app/contracts';
import {
  assertSessionStamp,
  getSessionStamp,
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
    // No socket event carries a save (it is personal): returning to the tab is the sync, so it
    // refetches every time, also within the client's default staleTime.
    refetchOnWindowFocus: 'always',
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

/**
 * Requests per message, one after another: a Remove clicked while its Save is still in flight
 * must reach the server after it, or the row would stay saved against the user's last click.
 * Keyed per query client, so every hook instance of one app (the feed menu, the Saved page) shares
 * the order; different messages do not wait for each other.
 */
const inFlight = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();

function inOrder<T>(queryClient: QueryClient, key: string, request: () => Promise<T>): Promise<T> {
  let queue = inFlight.get(queryClient);
  if (queue === undefined) {
    queue = new Map();
    inFlight.set(queryClient, queue);
  }
  const previous = queue.get(key) ?? Promise.resolve();
  const session = getSessionStamp();
  const send = () => {
    assertSessionStamp(session);
    return request();
  };
  // The previous request's outcome is its own mutation's business: this one runs either way.
  const next = previous.then(send, send);
  queue.set(key, next);
  const forget = () => {
    if (queue.get(key) === next) queue.delete(key);
  };
  next.then(forget, forget);
  return next;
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
      inOrder(queryClient, `${channelId}:${messageId}`, () =>
        saved ? savedMessageSave(channelId, messageId) : savedMessageRemove(channelId, messageId),
      ),
    onMutate: async ({ channelId, messageId, saved }: SaveToggle) => {
      const session = getSessionStamp();
      const queryKey = getSavedMessageListInChannelQueryKey(channelId);
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ChannelSavedMessageIdsResponse>(queryKey);
      // Without a cached list (the channel was never opened, e.g. "Remove" on the Saved page)
      // there is nothing to flip: writing one would claim the channel has no other saves.
      if (previous !== undefined) setSaved(queryClient, channelId, messageId, saved);
      return { previous, session };
    },
    onError: (_error, { channelId }, context) => {
      // The list is personal: an ended session's copy must not come back.
      if (context?.previous !== undefined && context.session === getSessionStamp()) {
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
