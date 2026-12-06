import { type Query, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  ChannelChangedEvent,
  ChannelRemovedEvent,
  DIRECT_MESSAGES_CHANGED_EVENT,
  DirectMessagesChangedEvent,
} from '@app/contracts';
import { useStore } from 'zustand';
import {
  type AppSocket,
  getChannelGetByIdQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListGroupConversationsQueryKey,
  getChannelListMembersQueryKey,
  getSocket,
  registerCatchUp,
  runCatchUp,
  sessionStore,
} from '@/shared/api';

const CONVERSATION_LIST_KEY = /^\/api\/workspaces\/[^/]+\/(direct-messages|group-conversations)$/;
const PROJECT_CHANNEL_LIST_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/channels$/;
const CHANNEL_DETAIL_KEY = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)$/;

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
          CONVERSATION_LIST_KEY.test(key) ||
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
 * A channel detail query of a conversation, a DM or a group (UL-182): its membership, and for a DM
 * its peer, decide whether the page shows the composer. A loaded detail says so by its `type`. A
 * first load still in flight has no data yet, so it counts as a conversation when the workspace's
 * cached DM or group list names that channel (the sidebar loads both lists).
 */
function isConversationDetail(
  queryClient: QueryClient,
  query: { queryKey: readonly unknown[]; state: { data: unknown } },
): boolean {
  const match = CHANNEL_DETAIL_KEY.exec(firstKey(query));
  if (!match) return false;
  const [, slug = '', channelId = ''] = match;
  const { data } = query.state;
  if (data !== undefined) {
    return (
      typeof data === 'object' &&
      data !== null &&
      'type' in data &&
      (data.type === 'DM' || data.type === 'GROUP')
    );
  }
  const id = channelId.toLowerCase();
  const names = (list: unknown) =>
    Array.isArray(list) &&
    list.some(
      (entry: unknown) =>
        typeof entry === 'object' &&
        entry !== null &&
        'channelId' in entry &&
        typeof entry.channelId === 'string' &&
        entry.channelId.toLowerCase() === id,
    );
  return (
    names(queryClient.getQueryData(getChannelListDirectMessagesQueryKey(slug))) ||
    names(queryClient.getQueryData(getChannelListGroupConversationsQueryKey(slug)))
  );
}

/**
 * A channel detail whose first load is still in flight: no data yet, so its type is unknown.
 * It may be a DM or a group opened before the sidebar's lists arrived, whose answer was read before a
 * disconnect and a missed `direct-messages:changed`.
 */
function isFirstDetailLoadInFlight(query: {
  queryKey: readonly unknown[];
  state: { data: unknown; fetchStatus: string };
}): boolean {
  return (
    CHANNEL_DETAIL_KEY.test(firstKey(query)) &&
    query.state.data === undefined &&
    query.state.fetchStatus === 'fetching'
  );
}

/**
 * `direct-messages:changed` (UL-181): a DM of this workspace was created, or its peer left the
 * workspace or came back. The workspace's DM list refetches, and so does that DM, whose peer
 * decides whether an open page shows the composer or the read-only notice. A request already in
 * flight may have read before the change committed, so it is cancelled and sent again.
 */
export function applyDirectMessagesChanged(
  queryClient: QueryClient,
  payload: unknown,
): Promise<void> {
  const parsed = DirectMessagesChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('direct-messages:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId } = parsed.data;
  const refetch = async (queryKey: readonly unknown[]) => {
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey });
  };
  return Promise.all([
    refetch(getChannelListDirectMessagesQueryKey(workspaceSlug)),
    refetch(getChannelListGroupConversationsQueryKey(workspaceSlug)),
    refetch(getChannelGetByIdQueryKey(workspaceSlug, channelId)),
  ]).then(() => undefined);
}

/**
 * `channel:changed` (UL-464): the user's role in this channel changed. The channel refetches, so
 * its manage controls follow `canManageChannel`, and so does a cached roster, whose role menus and
 * invite form follow the new role. A request already in flight may have read before the change
 * committed, so it is cancelled and sent again.
 */
export function applyChannelChanged(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ChannelChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('channel:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId } = parsed.data;
  const refetch = async (queryKey: readonly unknown[]) => {
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey });
  };
  return Promise.all([
    refetch(getChannelGetByIdQueryKey(workspaceSlug, channelId)),
    refetch(getChannelListMembersQueryKey(workspaceSlug, channelId)),
  ]).then(() => undefined);
}

/**
 * Refetches the channel lists after a connect. After a disconnect project channel lists and
 * conversation details join them, because their change events may have been missed. The promise
 * settles when TanStack Query has finished the refetches the invalidation started, so the
 * connection's `syncing` state covers the whole catch-up.
 */
function invalidateChannelAccessQueries(
  queryClient: QueryClient,
  refetchProjects: boolean,
): Promise<void> {
  const isListKey = (key: string) =>
    CONVERSATION_LIST_KEY.test(key) || (refetchProjects && PROJECT_CHANNEL_LIST_KEY.test(key));
  if (!refetchProjects) {
    return queryClient
      .invalidateQueries({ predicate: (query) => isListKey(firstKey(query)) })
      .then(() => undefined);
  }
  // Decided now, while the cached DM and group lists still name the conversations whose first
  // load is in flight. Such a load may have read the conversation before the disconnect and a
  // missed `direct-messages:changed` or `channel:removed`. A refetch would reuse an in-flight
  // fetch that has no data yet (TanStack cancels only a fetch that has), so these are cancelled
  // first, then fetched again. A first load that started before the lists were cached cannot be
  // told apart from a channel's, so every channel detail still in its first load is re-run too,
  // whatever its type. That is the trade-off: usually none or one such query is pending, and
  // repeating a request that has not answered yet costs one GET. Loaded details of project
  // channels (PUBLIC, PRIVATE) are left alone.
  const conversations = queryClient.getQueryCache().findAll({
    predicate: (query) =>
      isConversationDetail(queryClient, query) || isFirstDetailLoadInFlight(query),
  });
  const isConversation = (query: object) => conversations.some((detail) => detail === query);
  // The lists are cancelled too: a first list load that read before a missed event would
  // otherwise absorb the refetch and land its stale answer (TanStack cancels only on data).
  const isStale = (query: Query) => isListKey(firstKey(query)) || isConversation(query);
  return queryClient
    .cancelQueries({ predicate: isStale })
    .then(() => queryClient.invalidateQueries({ predicate: isStale }))
    .then(() => undefined);
}

/**
 * Listens to `channel:removed`, `direct-messages:changed` and `channel:changed`. An event sent
 * while the socket was down is lost (at most once), so the first `connect` after a `disconnect`
 * catches up the channel lists, the DM and group details and any channel detail whose first load
 * is still in flight as well. The connection transport runs that catch-up and owns the `syncing`
 * state; an open channel the user lost refetches on its own when its feed reconnects.
 *
 * An event that arrives while a catch-up runs cancels the catch-up's in-flight refetch of the
 * same query (it may have read before the change) and starts its own. The catch-up's promise then
 * settles before the replacement has: so the replacement joins the catch-up bookkeeping
 * (`runCatchUp`), and `syncing` lasts until the refreshed data is in.
 *
 * Subscribing on a live connection (a remount) runs the catch-up at once but quietly
 * (`runCatchUp`): it is not a reconnect, so it does not show the syncing banner.
 */
export function subscribeToChannelAccess(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  let missedEvents = false;
  // Catch-ups of this subscription (and the event refetches that joined them) not yet settled.
  let catchingUp = 0;
  const counted = async (task: () => Promise<void>) => {
    catchingUp += 1;
    try {
      await task();
    } finally {
      catchingUp -= 1;
    }
  };
  const handle =
    (apply: (queryClient: QueryClient, payload: unknown) => Promise<void>) =>
    (payload: unknown) => {
      const refetch = () => apply(queryClient, payload);
      void (catchingUp > 0 ? runCatchUp(() => counted(refetch)) : refetch());
    };
  const onRemoved = handle(applyChannelRemoved);
  const onDirectMessagesChanged = handle(applyDirectMessagesChanged);
  const onChannelChanged = handle(applyChannelChanged);
  const onDisconnect = () => {
    missedEvents = true;
  };
  const catchUpTask = () =>
    counted(() => {
      const refetchProjects = missedEvents;
      missedEvents = false;
      return invalidateChannelAccessQueries(queryClient, refetchProjects);
    });
  const unregisterCatchUp = registerCatchUp(catchUpTask);

  socket.on(CHANNEL_REMOVED_EVENT, onRemoved);
  socket.on(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
  socket.on(CHANNEL_CHANGED_EVENT, onChannelChanged);
  socket.on('disconnect', onDisconnect);
  if (socket.connected) void runCatchUp(catchUpTask);

  return () => {
    unregisterCatchUp();
    socket.off(CHANNEL_REMOVED_EVENT, onRemoved);
    socket.off(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
    socket.off(CHANNEL_CHANGED_EVENT, onChannelChanged);
    socket.off('disconnect', onDisconnect);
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
