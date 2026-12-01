import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  isSeqGap,
  MESSAGE_NEW_EVENT,
  mergeMessages,
  MessageNewEvent,
  type MessageResponse,
  resetFeed,
} from '@app/contracts';
import {
  type AppSocket,
  getMessagesListQueryKey,
  getSocket,
  type MessagesList200,
  messagesList,
  useMessagesCreate,
  useMessagesList,
} from '@/shared/api';

/** The simple channel page of UL-183 shows the newest fifty messages. */
export const CHANNEL_MESSAGES_LIMIT = 50;

const historyParams = { limit: String(CHANNEL_MESSAGES_LIMIT) } as const;

function messagesQueryKey(channelId: string) {
  return getMessagesListQueryKey(channelId, historyParams);
}

function insertMessage(page: MessagesList200, message: MessageResponse): MessagesList200 {
  const merged = mergeMessages(page.messages, [message]);
  return {
    ...page,
    messages: merged.slice(-CHANNEL_MESSAGES_LIMIT),
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
  };
}

function mergeRefetchedPage(
  current: MessagesList200 | undefined,
  page: MessagesList200,
): MessagesList200 {
  if (!current) return page;
  const merged = resetFeed(current.messages, page.messages);
  return {
    ...page,
    messages: merged.slice(-CHANNEL_MESSAGES_LIMIT),
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
  };
}

/** Drops any older in-flight read, then refetches the newest page. */
function refetchMessages(queryClient: QueryClient, channelId: string): void {
  const queryKey = messagesQueryKey(channelId);
  // Before the first page arrives an invalidation would join that in-flight request, which may
  // have read the channel before the change committed: cancel it so the refetch starts now.
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

/**
 * Patches the open channel's newest-page cache from one wire payload. Invalid payloads and other
 * channels are ignored. A seq above a gap means an event was lost on a live connection: the new
 * message is still shown, and the page is refetched so the hole does not stay until a reload.
 */
export function applyMessageNewEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = MessageNewEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('message:new: ignored an invalid payload', parsed.error);
    return;
  }
  const { message } = parsed.data;
  if (message.channelId !== channelId) return;

  const queryKey = messagesQueryKey(channelId);
  const page = queryClient.getQueryData<MessagesList200>(queryKey);
  if (!page) {
    refetchMessages(queryClient, channelId);
    return;
  }
  const gap = isSeqGap(page.messages, message, page.messages.length === 0 ? '0' : null);
  queryClient.setQueryData<MessagesList200>(queryKey, (current) =>
    current ? insertMessage(current, message) : current,
  );
  if (gap) refetchMessages(queryClient, channelId);
}

/**
 * One subscription for the open channel. It only adds and removes listeners: the socket itself
 * belongs to the session, and `off` on unmount leaves the cache untouched. Events sent while the
 * socket was down are lost (at most once, STACK §4.3), so the first `connect` after a `disconnect`
 * refetches the newest page; the seq-based catch-up is UL-186.
 */
export function subscribeToChannelMessages(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  let missedEvents = false;
  const onMessage = (payload: unknown) => {
    applyMessageNewEvent(queryClient, channelId, payload);
  };
  const onDisconnect = () => {
    missedEvents = true;
  };
  const onConnect = () => {
    if (!missedEvents) return;
    missedEvents = false;
    refetchMessages(queryClient, channelId);
  };
  socket.on(MESSAGE_NEW_EVENT, onMessage);
  socket.on('disconnect', onDisconnect);
  socket.on('connect', onConnect);
  return () => {
    socket.off(MESSAGE_NEW_EVENT, onMessage);
    socket.off('disconnect', onDisconnect);
    socket.off('connect', onConnect);
  };
}

export function useLiveChannelMessages(channelId: string): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToChannelMessages(channelId, queryClient, getSocket()),
    [channelId, queryClient],
  );
}

export function useChannelMessages(channelId: string) {
  const queryClient = useQueryClient();
  return useMessagesList(channelId, historyParams, {
    query: {
      queryFn: async ({ signal }) => {
        const page = await messagesList(channelId, historyParams, { signal });
        return mergeRefetchedPage(
          queryClient.getQueryData<MessagesList200>(messagesQueryKey(channelId)),
          page,
        );
      },
    },
  });
}

/**
 * Sends one message and inserts the canonical 201 answer into the newest-page cache. The query is
 * invalidated as well: the optimistic-looking cache write makes the answer visible at once, while
 * the refetch reconciles it with anything another member posted meanwhile. `mergeMessages` keeps
 * this copy and the sender's own `message:new` one row.
 */
export function useSendMessage(channelId: string) {
  const queryClient = useQueryClient();
  return useMessagesCreate({
    mutation: {
      onSuccess: (message) => {
        const queryKey = messagesQueryKey(channelId);
        queryClient.setQueryData<MessagesList200>(queryKey, (page) =>
          page ? insertMessage(page, message) : page,
        );
        refetchMessages(queryClient, channelId);
      },
    },
  });
}
