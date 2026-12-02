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
 * belongs to the session, and `off` on unmount leaves the cache untouched. The feed reads the
 * newest page again whenever it may have missed something:
 * - when the subscription starts: events of this channel are ignored while it is not open, so a
 *   cached page (even one still fresh by `staleTime`) misses what arrived meanwhile. A first load
 *   already in flight is joined, not repeated;
 * - on every `connect` while subscribed: the first one closes the window between the page's `GET`
 *   and the socket joining its rooms, a later one the events lost while it was down (at most once,
 *   STACK §4.3).
 * A refetched page is merged with what is cached (`resetFeed`), so a live message that arrived
 * during the request stays. The seq-based catch-up is UL-186.
 */
export function subscribeToChannelMessages(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const onMessage = (payload: unknown) => {
    applyMessageNewEvent(queryClient, channelId, payload);
  };
  const onConnect = () => {
    refetchMessages(queryClient, channelId);
  };
  socket.on(MESSAGE_NEW_EVENT, onMessage);
  socket.on('connect', onConnect);
  void queryClient.invalidateQueries(
    { queryKey: messagesQueryKey(channelId) },
    { cancelRefetch: false },
  );
  return () => {
    socket.off(MESSAGE_NEW_EVENT, onMessage);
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

/**
 * How often an open, visible feed reads its newest page again. Live delivery is at most once: a
 * `message:new` the server dropped (a Redis outage, ADR-0006 amendment) leaves no trace on a socket
 * that stays connected when it was the last message, since no later `seq` reveals the gap and no
 * `connect` follows. This bounds that blind spot. A hidden tab does not poll; it refetches when it
 * is shown again (`refetchOnWindowFocus: 'always'`, which also covers a focus within `staleTime`).
 */
export const FEED_RECOVERY_INTERVAL_MS = 60_000;

export function useChannelMessages(channelId: string) {
  const queryClient = useQueryClient();
  return useMessagesList(channelId, historyParams, {
    query: {
      refetchInterval: FEED_RECOVERY_INTERVAL_MS,
      refetchOnWindowFocus: 'always',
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
