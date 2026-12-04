import { useEffect } from 'react';
import {
  type InfiniteData,
  type QueryClient,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  isSeqGap,
  MESSAGE_NEW_EVENT,
  mergeMessages,
  MessageNewEvent,
  type MessageResponse,
  resetFeed,
  syncedSeq,
} from '@app/contracts';
import {
  type AppSocket,
  getMessagesListQueryKey,
  getSocket,
  type MessagesList200,
  messagesList,
  useMessagesCreate,
} from '@/shared/api';
import { clearSentChannelDraft } from './composer-drafts';

/** Number of messages requested for one page. */
export const CHANNEL_MESSAGES_LIMIT = 50;
export const CHANNEL_MESSAGES_MAX_PAGES = 10;

const historyParams = { limit: String(CHANNEL_MESSAGES_LIMIT) } as const;

// Each page stores its first row's index relative to the live page at the start of the session.
type ChannelMessagesPage = MessagesList200 & { offset?: number };
interface HistoryCursor {
  beforeSeq: string;
  endOffset: number;
}
type ChannelMessagesData = InfiniteData<ChannelMessagesPage, HistoryCursor | null>;

const isViewingHistory = (data?: ChannelMessagesData) => data?.pageParams[0] != null;

function olderCursor(page: ChannelMessagesPage): HistoryCursor | undefined {
  const oldest = page.messages[0];
  return page.hasMore && oldest
    ? { beforeSeq: oldest.seq, endOffset: page.offset ?? 0 }
    : undefined;
}

function readOlderCursor(data: ChannelMessagesData) {
  const oldestPage = data.pages.at(-1);
  return oldestPage ? olderCursor(oldestPage) : undefined;
}

export function messagesQueryKey(channelId: string) {
  return [...getMessagesListQueryKey(channelId, historyParams), 'infinite'] as const;
}

function selectMessages(data: ChannelMessagesData) {
  return {
    messages: data.pages.toReversed().flatMap((page) => page.messages),
    offset: data.pages.at(-1)?.offset ?? 0,
    isViewingHistory: isViewingHistory(data),
  };
}

// A live page can receive messages beyond one server page. Roll over in batches so an open
// channel stays bounded even when the user has loaded history and keeps receiving messages.
function boundLivePage(data: ChannelMessagesData): ChannelMessagesData {
  const [live, ...history] = data.pages;
  if (!live || isViewingHistory(data) || live.messages.length < 2 * CHANNEL_MESSAGES_LIMIT) {
    return data;
  }

  const liveOffset = live.offset ?? 0;
  const pages: ChannelMessagesPage[] = [];
  const pageParams: ChannelMessagesData['pageParams'] = [null];
  for (let end = live.messages.length; end > 0;) {
    const start = Math.max(0, end - CHANNEL_MESSAGES_LIMIT);
    const messages = live.messages.slice(start, end);
    pages.push({ messages, offset: liveOffset + start, hasMore: start > 0 || live.hasMore });
    const oldest = messages[0];
    if (start > 0 && oldest) {
      pageParams.push({ beforeSeq: oldest.seq, endOffset: liveOffset + start });
    }
    end = start;
  }

  return {
    pages: [...pages, ...history].slice(0, CHANNEL_MESSAGES_MAX_PAGES),
    pageParams: [...pageParams, ...data.pageParams.slice(1)].slice(0, CHANNEL_MESSAGES_MAX_PAGES),
  };
}

function insertMessage(
  page: ChannelMessagesPage,
  message: MessageResponse,
  keepBoundary: boolean,
): ChannelMessagesPage {
  const merged = mergeMessages(page.messages, [message]);
  return {
    ...page,
    messages: keepBoundary ? [...merged] : merged.slice(-CHANNEL_MESSAGES_LIMIT),
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
  };
}

function mergeRefetchedPage(
  current: ChannelMessagesPage | undefined,
  page: MessagesList200,
  keepBoundary: boolean,
): ChannelMessagesPage {
  if (!current) return page;
  const oldest = current.messages[0];
  const syncedThrough = keepBoundary ? syncedSeq(current.messages) : null;
  const firstFetched = page.messages[0];
  if (
    keepBoundary &&
    oldest &&
    syncedThrough !== null &&
    firstFetched &&
    BigInt(firstFetched.seq) <= BigInt(syncedThrough) + 1n
  ) {
    // Preserve the cursor between the live page and the loaded history on polling or reconnect.
    const boundary = BigInt(oldest.seq);
    const fresh = page.messages.filter((message) => BigInt(message.seq) >= boundary);
    return {
      messages: [...mergeMessages(current.messages, fresh)],
      hasMore: current.hasMore,
      offset: current.offset,
    };
  }
  // A fresh page beyond the contiguous range needs a new cursor so history reads fill the gap.
  const merged = resetFeed(current.messages, page.messages);
  const messages = merged.slice(-CHANNEL_MESSAGES_LIMIT);
  const newOldest = messages[0];
  const offset =
    keepBoundary && oldest && newOldest
      ? (current.offset ?? 0) + Number(BigInt(newOldest.seq) - BigInt(oldest.seq))
      : current.offset;
  return {
    ...page,
    offset,
    messages,
    hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
  };
}

function preserveLiveTail(
  current: ChannelMessagesData | undefined,
  incoming: ChannelMessagesData,
): ChannelMessagesData {
  const cached = current?.pages[0];
  const [fresh, ...history] = incoming.pages;
  const cachedNewest = cached?.messages.at(-1);
  const freshNewest = fresh?.messages.at(-1);
  if (
    !cached ||
    !fresh ||
    !cachedNewest ||
    isViewingHistory(current) ||
    isViewingHistory(incoming)
  ) {
    return incoming;
  }
  if (freshNewest && BigInt(freshNewest.seq) >= BigInt(cachedNewest.seq)) return incoming;

  // A refresh of several pages can receive a live event after the newest page has already loaded.
  const messages = resetFeed(cached.messages, fresh.messages);
  const keepBoundary = history.length > 0;
  return {
    ...incoming,
    pages: [
      {
        ...fresh,
        messages: keepBoundary ? [...messages] : messages.slice(-CHANNEL_MESSAGES_LIMIT),
        hasMore: fresh.hasMore || (!keepBoundary && messages.length > CHANNEL_MESSAGES_LIMIT),
      },
      ...history,
    ],
  };
}

export function returnToLatestMessages(queryClient: QueryClient, channelId: string): void {
  void queryClient.resetQueries({ queryKey: messagesQueryKey(channelId), exact: true });
}

/** Drops any older in-flight read, then refetches the newest page. */
function refetchMessages(queryClient: QueryClient, channelId: string): void {
  const queryKey = messagesQueryKey(channelId);
  if (isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) return;
  // Before the first page arrives an invalidation would join that in-flight request, which may
  // have read the channel before the change committed: cancel it so the refetch starts now.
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
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  // Once the live page has been evicted, the latest messages belong outside this window.
  if (isViewingHistory(data)) return;
  const page = data?.pages[0];
  if (!page) {
    refetchMessages(queryClient, channelId);
    return;
  }
  const oldest = page.messages[0];
  const state = queryClient.getQueryState(queryKey);
  const loadingHistory =
    state?.fetchStatus !== 'idle' && state?.fetchMeta?.fetchMore?.direction === 'forward';
  const gap = isSeqGap(page.messages, message, page.messages.length === 0 ? '0' : null);
  queryClient.setQueryData<ChannelMessagesData>(queryKey, (current) => {
    const newestPage = current?.pages[0];
    if (!current || !newestPage) return current;
    const keepBoundary = loadingHistory || current.pages.length > 1;
    if (keepBoundary && oldest && BigInt(message.seq) < BigInt(oldest.seq)) return current;

    return {
      ...current,
      pages: [insertMessage(newestPage, message, keepBoundary), ...current.pages.slice(1)],
    };
  });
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
  const queryKey = messagesQueryKey(channelId);
  if (isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) {
    returnToLatestMessages(queryClient, channelId);
  } else {
    void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }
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
  const queryKey = messagesQueryKey(channelId);
  return useInfiniteQuery({
    queryKey,
    initialPageParam: null as HistoryCursor | null,
    getNextPageParam: olderCursor,
    maxPages: CHANNEL_MESSAGES_MAX_PAGES,
    structuralSharing: (previous, next) => {
      // The observer also applies structural sharing to the selected flat list.
      if (!next || typeof next !== 'object' || !('pages' in next)) {
        return replaceEqualDeep(previous, next);
      }
      const current = previous as ChannelMessagesData | undefined;
      const incoming = next as ChannelMessagesData;
      const oldest = incoming.pages.at(-1);
      const cursor = incoming.pageParams.at(-1);
      const expectedCursor = current && readOlderCursor(current);
      const state = queryClient.getQueryState(queryKey);
      const fetchingOlder =
        state?.fetchStatus !== 'idle' && state?.fetchMeta?.fetchMore?.direction === 'forward';
      if (
        fetchingOlder &&
        current &&
        oldest &&
        cursor &&
        cursor.beforeSeq === expectedCursor?.beforeSeq
      ) {
        // Preserve live updates that arrived while the history request used its cache snapshot.
        const pages = [...current.pages, oldest].slice(-CHANNEL_MESSAGES_MAX_PAGES);
        return replaceEqualDeep(current, boundLivePage({ pages, pageParams: incoming.pageParams }));
      }
      const settled = fetchingOlder ? incoming : boundLivePage(preserveLiveTail(current, incoming));
      return replaceEqualDeep(current, settled);
    },
    refetchInterval: (query) =>
      isViewingHistory(query.state.data) ? false : FEED_RECOVERY_INTERVAL_MS,
    refetchOnWindowFocus: (query) => (isViewingHistory(query.state.data) ? false : 'always'),
    refetchOnMount: (query) => !isViewingHistory(query.state.data),
    select: selectMessages,
    queryFn: async ({ pageParam, signal }) => {
      if (pageParam !== null) {
        const page = await messagesList(
          channelId,
          { ...historyParams, beforeSeq: pageParam.beforeSeq },
          { signal },
        );
        return { ...page, offset: pageParam.endOffset - page.messages.length };
      }

      const page = await messagesList(channelId, historyParams, { signal });
      const current = queryClient.getQueryData<ChannelMessagesData>(queryKey);
      return mergeRefetchedPage(current?.pages[0], page, (current?.pages.length ?? 0) > 1);
    },
  });
}

/**
 * Inserts the canonical POST response into the live page. If the sender has scrolled past the
 * cache window, reload the latest page so the confirmed message is visible again.
 */
export function useSendMessage(channelId: string) {
  const queryClient = useQueryClient();
  return useMessagesCreate({
    mutation: {
      onSuccess: (message, variables) => {
        const data = queryClient.getQueryData<ChannelMessagesData>(messagesQueryKey(channelId));
        if (isViewingHistory(data)) {
          returnToLatestMessages(queryClient, channelId);
        } else {
          applyMessage(queryClient, channelId, message);
        }
        clearSentChannelDraft(channelId, variables.data.clientMsgId);
      },
    },
  });
}
