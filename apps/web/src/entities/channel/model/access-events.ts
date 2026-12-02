import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_REMOVED_EVENT,
  ChannelRemovedEvent,
  DIRECT_MESSAGES_CHANGED_EVENT,
  DirectMessagesChangedEvent,
} from '@app/contracts';
import { useStore } from 'zustand';
import {
  type AppSocket,
  getChannelListDirectMessagesQueryKey,
  getSocket,
  sessionStore,
} from '@/shared/api';

const DIRECT_MESSAGE_LIST_KEY = /^\/api\/workspaces\/[^/]+\/direct-messages$/;
const PROJECT_CHANNEL_LIST_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/channels$/;

function firstKey(query: { queryKey: readonly unknown[] }): string {
  const [first] = query.queryKey;
  return typeof first === 'string' ? first : '';
}

/**
 * `channel:removed` (ADR-0006): the user lost read access to these channels. Every channel list
 * refetches (the sidebar drops them), and so does an open channel, whose api answer is now 404:
 * the page shows its "not found or no access" state. The cached feeds and rosters of the lost
 * channels are dropped once that refetch is done, so nothing of them stays in memory. The server
 * already stopped sending their messages; this only tidies the UI.
 */
export function applyChannelRemoved(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ChannelRemovedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('channel:removed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const ids = parsed.data.channelIds.map((id) => id.toLowerCase());
  const isLostChannel = (key: string) =>
    ids.some((id) => key.toLowerCase().endsWith(`/channels/${id}`));
  const isLostChannelData = (key: string) =>
    ids.some((id) => {
      const lower = key.toLowerCase();
      return lower === `/api/channels/${id}/messages` || lower.endsWith(`/channels/${id}/members`);
    });

  return queryClient
    .invalidateQueries({
      predicate: (query) => {
        const key = firstKey(query);
        return (
          DIRECT_MESSAGE_LIST_KEY.test(key) ||
          PROJECT_CHANNEL_LIST_KEY.test(key) ||
          isLostChannel(key)
        );
      },
    })
    .then(() => {
      queryClient.removeQueries({ predicate: (query) => isLostChannelData(firstKey(query)) });
    });
}

/**
 * Listens to `channel:removed`. A `channel:removed` sent while the socket was down is lost (at
 * most once), so the first `connect` after a `disconnect` refetches the channel lists as well; an
 * open channel the user lost refetches on its own when its feed reconnects.
 */
export function subscribeToChannelAccess(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  let missedEvents = false;
  const onRemoved = (payload: unknown) => {
    void applyChannelRemoved(queryClient, payload);
  };
  const onDirectMessagesChanged = (payload: unknown) => {
    const parsed = DirectMessagesChangedEvent.safeParse(payload);
    if (!parsed.success) return;
    const filter = { queryKey: getChannelListDirectMessagesQueryKey(parsed.data.workspaceSlug) };
    // The initial request may have read the list before this DM committed.
    void queryClient.cancelQueries(filter).then(() => queryClient.invalidateQueries(filter));
  };
  const onDisconnect = () => {
    missedEvents = true;
  };
  const onConnect = () => {
    const refetchProjects = missedEvents;
    missedEvents = false;
    void queryClient.invalidateQueries({
      predicate: (query) => {
        const key = firstKey(query);
        return (
          DIRECT_MESSAGE_LIST_KEY.test(key) ||
          (refetchProjects && PROJECT_CHANNEL_LIST_KEY.test(key))
        );
      },
    });
  };
  socket.on(CHANNEL_REMOVED_EVENT, onRemoved);
  socket.on(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
  socket.on('disconnect', onDisconnect);
  socket.on('connect', onConnect);
  return () => {
    socket.off(CHANNEL_REMOVED_EVENT, onRemoved);
    socket.off(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
    socket.off('disconnect', onDisconnect);
    socket.off('connect', onConnect);
  };
}

/**
 * One listener per app for the signed-in user's access changes. Attached only while somebody is
 * signed in, so a guest's tab never creates the socket (UL-184).
 */
export function useChannelAccessEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToChannelAccess(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
