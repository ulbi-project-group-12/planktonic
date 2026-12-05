import { useEffect } from 'react';
import {
  useQueryClient,
  type DataTag,
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
} from '@tanstack/react-query';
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
  messagesCreate,
  type MessagesList200,
  messagesList,
  useMessagesCreate,
  useMessagesList,
} from '@/shared/api';
import {
  addPendingOutgoing,
  buildFeedRows,
  classifySendError,
  confirmOutgoing,
  failOutgoing,
  removeOutgoing,
  sendAnnouncement,
  type OutgoingMessage,
  type FeedRow,
  type SendAnnouncement,
} from './outgoing-messages';
import {
  addPendingChannelSend,
  confirmPendingChannelSend,
  failPendingChannelSend,
  removePendingChannelSend,
} from './composer-drafts';

/** The simple channel page of UL-183 shows the newest fifty messages. */
export const CHANNEL_MESSAGES_LIMIT = 50;

/** How long the client waits for a message send before treating it as a timeout. */
const SEND_TIMEOUT_MS = 5_000;

interface SendHandle {
  controller: AbortController;
  reject: (error: Error) => void;
}

/** Handles for sends currently in flight, keyed by `clientMsgId`. */
const sendHandles = new Map<string, SendHandle>();

/** Aborts one in-flight send, if it is still pending. */
export function abortSend(clientMsgId: string): void {
  const handle = sendHandles.get(clientMsgId);
  if (!handle) return;
  handle.controller.abort();
  const cancelled = new Error('Send cancelled');
  cancelled.name = 'AbortError';
  handle.reject(cancelled);
}

const historyParams = { limit: String(CHANNEL_MESSAGES_LIMIT) } as const;

/** Client-side page kept in the TanStack Query cache: confirmed messages plus outgoing rows. */
export interface ChannelFeedPage {
  readonly messages: readonly MessageResponse[];
  readonly hasMore: boolean;
  readonly outgoing: readonly OutgoingMessage[];
}

function messagesQueryKey(channelId: string) {
  return getMessagesListQueryKey(channelId, historyParams);
}

function insertMessage(page: ChannelFeedPage, message: MessageResponse): ChannelFeedPage {
  const merged = mergeMessages(page.messages, [message]);
  return {
    ...page,
    messages: merged.slice(-CHANNEL_MESSAGES_LIMIT),
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
    outgoing: confirmOutgoing(page.outgoing, message.clientMsgId),
  };
}

function mergeRefetchedPage(
  current: ChannelFeedPage | undefined,
  page: MessagesList200,
): ChannelFeedPage {
  if (!current) return { ...page, outgoing: [] };
  const merged = resetFeed(current.messages, page.messages);
  const confirmedKeys = new Set(page.messages.map((message) => message.clientMsgId.toLowerCase()));
  const outgoing = current.outgoing.filter(
    (row) => !confirmedKeys.has(row.clientMsgId.toLowerCase()),
  );
  return {
    ...page,
    messages: merged.slice(-CHANNEL_MESSAGES_LIMIT),
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
    outgoing,
  };
}

/** Drops any older in-flight read, then refetches the newest page. */
function refetchMessages(queryClient: QueryClient, channelId: string): void {
  const queryKey = messagesQueryKey(channelId);
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

/**
 * Puts one confirmed message (a live `message:new` or the sender's own 201) into the newest-page
 * cache. A seq above a gap means something before it never reached this client (an event lost on
 * a live connection, or posted while the socket was down): the message is still shown, and the
 * page is refetched so the hole does not stay until a reload. Without a cached page there is
 * nothing to patch, so the page is read.
 */
function applyMessage(queryClient: QueryClient, channelId: string, message: MessageResponse): void {
  const queryKey = messagesQueryKey(channelId);
  const page = queryClient.getQueryData<ChannelFeedPage>(queryKey);
  if (!page) {
    refetchMessages(queryClient, channelId);
    return;
  }
  const gap = isSeqGap(page.messages, message, page.messages.length === 0 ? '0' : null);
  queryClient.setQueryData<ChannelFeedPage>(queryKey, (current) =>
    current ? insertMessage(current, message) : current,
  );
  if (gap) refetchMessages(queryClient, channelId);
}

/**
 * Patches the open channel's newest-page cache from one wire payload (`applyMessage`). Invalid
 * payloads and other channels are ignored.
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
  applyMessage(queryClient, channelId, message);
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

export function useChannelMessages(
  channelId: string,
): UseQueryResult<ChannelFeedPage> & { queryKey: DataTag<QueryKey, ChannelFeedPage> } {
  const queryClient = useQueryClient();
  return useMessagesList(channelId, historyParams, {
    query: {
      refetchInterval: FEED_RECOVERY_INTERVAL_MS,
      refetchOnWindowFocus: 'always',
      queryFn: async ({ signal }) => {
        const page = await messagesList(channelId, historyParams, { signal });
        return mergeRefetchedPage(
          queryClient.getQueryData<ChannelFeedPage>(messagesQueryKey(channelId)),
          page,
        ) as unknown as MessagesList200;
      },
    },
  }) as UseQueryResult<ChannelFeedPage> & { queryKey: DataTag<QueryKey, ChannelFeedPage> };
}

/**
 * Sends one message. An optimistic pending row is inserted synchronously (`onMutate`), the canonical
 * 201 or `message:new` confirms it, and a network/server/5xx error turns it into a failed row with
 * Retry. `clientMsgId` is created once per logical message and reused on Retry. No automatic
 * retries: the user chooses when to retry.
 */
export function useSendMessage(channelId: string) {
  const queryClient = useQueryClient();
  const queryKey = messagesQueryKey(channelId);
  return useMessagesCreate({
    mutation: {
      retry: false,
      // The send must own its offline behavior: with the default networkMode React Query
      // pauses the mutation while its onlineManager is offline (a real browser fires the
      // `offline` event, e.g. on DevTools offline), so `mutationFn` would never run — no
      // offline check, no timeout, no abort handle. The row would hang in "sending" until
      // Cancel, and the paused send would still deliver after reconnect, resurrecting a
      // message the user cancelled. `always` runs `mutationFn` at once: it fails fast
      // below when offline, and Cancel/timeout settle the send for good.
      networkMode: 'always',
      mutationFn: async (variables) => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          throw new TypeError('offline');
        }
        const controller = new AbortController();
        let rejectRace: (error: Error) => void = () => undefined;
        const cancellablePromise = new Promise<never>((_, reject) => {
          rejectRace = reject;
        });
        sendHandles.set(variables.data.clientMsgId, { controller, reject: rejectRace });
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const sendPromise = messagesCreate(variables.channelId, variables.data, {
          signal: controller.signal,
        });
        try {
          return await Promise.race([
            sendPromise,
            cancellablePromise,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                controller.abort();
                const timeoutError = new Error('Send timed out');
                timeoutError.name = 'TimeoutError';
                reject(timeoutError);
              }, SEND_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(timeoutId);
          sendHandles.delete(variables.data.clientMsgId);
          // The abandoned fetch may settle late (an abort does not always settle it at once);
          // swallow it so it does not become an unhandled rejection.
          sendPromise.catch(() => undefined);
        }
      },
      onMutate: async (variables) => {
        const { clientMsgId, body } = variables.data;
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData<ChannelFeedPage>(queryKey);
        const createdAt = Date.now();
        addPendingChannelSend(channelId, { clientMsgId, body, createdAt, status: 'pending' });
        queryClient.setQueryData<ChannelFeedPage>(queryKey, (current) => {
          if (!current) {
            return {
              messages: [],
              hasMore: false,
              outgoing: [{ clientMsgId, body, createdAt, status: 'pending' }],
            };
          }
          return {
            ...current,
            outgoing: addPendingOutgoing(current.outgoing, clientMsgId, body),
          };
        });
        // If this was the first load of the channel, the cancelled in-flight read may never resolve,
        // so start a fresh fetch so history is loaded even if the send later fails.
        if (!previous) {
          void queryClient.invalidateQueries({ queryKey });
        }
        return previous;
      },
      onSuccess: (message) => {
        applyMessage(queryClient, channelId, message);
        confirmPendingChannelSend(channelId, message.clientMsgId);
      },
      onError: (error, variables) => {
        const failure = classifySendError(error);
        failPendingChannelSend(channelId, variables.data.clientMsgId, failure);
        queryClient.setQueryData<ChannelFeedPage>(queryKey, (current) => {
          if (!current) return current;
          return {
            ...current,
            outgoing: failOutgoing(current.outgoing, variables.data.clientMsgId, failure),
          };
        });
      },
    },
  });
}

/**
 * Drops one outgoing/failed row from the channel cache and from the backup store. Called when the
 * user dismisses a failed send or cancels a pending send that has not left the client yet.
 */
export function removeOutgoingMessage(
  queryClient: QueryClient,
  channelId: string,
  clientMsgId: string,
): void {
  abortSend(clientMsgId);
  const queryKey = messagesQueryKey(channelId);
  removePendingChannelSend(channelId, clientMsgId);
  queryClient.setQueryData<ChannelFeedPage>(queryKey, (current) => {
    if (!current) return current;
    return { ...current, outgoing: removeOutgoing(current.outgoing, clientMsgId) };
  });
}

export { sendAnnouncement, type SendAnnouncement };
export { buildFeedRows, keyOf, type FeedRow, type OutgoingMessage } from './outgoing-messages';

/** The rows shown in the feed: confirmed messages followed by outgoing rows. */
export function useChannelFeedRows(channelId: string): readonly FeedRow[] {
  const { data } = useChannelMessages(channelId);
  return buildFeedRows(data?.messages ?? [], data?.outgoing ?? []);
}
