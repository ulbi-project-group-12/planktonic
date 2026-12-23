import { useEffect } from 'react';
import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import {
  type GetThreadResponse,
  type MessageResponse,
  THREAD_RECENT_REPLIERS_LIMIT,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
  ThreadReplyNewEvent,
  type ThreadReplyResponse,
  type ThreadSummary,
} from '@app/contracts';
import {
  type AppSocket,
  getSessionGeneration,
  getSocket,
  registerCatchUp,
  runCatchUp,
  sessionStore,
  threadsCreate,
  threadsDelete,
  threadsList,
  threadsUpdate,
} from '@/shared/api';
import {
  addPendingChannelSend,
  confirmPendingChannelSend,
  failPendingChannelSend,
} from './composer-drafts';
import { applyThreadSummary } from './messages';
import { classifySendError, keyOf, OfflineError } from './outgoing-messages';

/**
 * The thread panel (UL-243): which thread is open, and the thread's replies in the query cache.
 *
 * The open thread is UI state (architecture §3.3), kept in Zustand outside the URL; a link may name
 * a thread to open (`?thread=`, `useThreadLink`). It belongs to
 * one channel: `useOpenThread` answers only for that channel, so switching channels hides the
 * panel, and coming back does not reopen a thread from long ago (`ChannelView` closes it).
 */

interface OpenThreadState {
  open: { channelId: string; rootId: string } | null;
}

const openThreadStore = createStore<OpenThreadState>()(() => ({ open: null }));

// Like the drafts: a thread open in one session must not show up in the next user's.
let threadGeneration = getSessionGeneration();
sessionStore.subscribe((state, prevState) => {
  const generation = getSessionGeneration();
  const sessionEnded = prevState.accessToken !== undefined && state.accessToken === undefined;
  if (sessionEnded || generation !== threadGeneration) {
    threadGeneration = generation;
    openThreadStore.setState({ open: null }, true);
  }
});

/** Opens the thread under `rootId` in the panel, replacing any open thread. */
export function openThread(channelId: string, rootId: string): void {
  openThreadStore.setState({ open: { channelId, rootId } });
}

/** Closes the panel. */
export function closeThread(): void {
  openThreadStore.setState({ open: null });
}

/** Calls `listener` whenever another thread opens or the open one closes; returns the unsubscribe. */
export function onOpenThreadChange(listener: (open: OpenThreadState['open']) => void): () => void {
  return openThreadStore.subscribe(({ open }) => {
    listener(open);
  });
}

/** The root id of the thread open in this channel, or null. */
export function useOpenThread(channelId: string): string | null {
  return useStore(openThreadStore, (state) =>
    state.open?.channelId === channelId ? state.open.rootId : null,
  );
}

/** Replies one thread page asks for. */
export const THREAD_REPLIES_LIMIT = 50;

/** Drafts and unconfirmed sends of a thread live next to the channel's under their own key. */
export function threadDraftKey(rootId: string): string {
  return `thread:${rootId}`;
}

/** The cache of one thread: `pageParams[i]` is the `afterThreadSeq` that `pages[i]` started at. */
export type ThreadData = InfiniteData<GetThreadResponse, number>;

export function threadQueryKey(channelId: string, rootId: string) {
  return ['thread', channelId, rootId] as const;
}

/** The root, as of the newest page read, and the replies of all pages, oldest first, each once. */
export interface ThreadView {
  root: MessageResponse;
  replies: ThreadReplyResponse[];
}

/** Flattens the pages for the panel. A reply read twice (a page re-read) shows once. */
export function selectThread(data: ThreadData): ThreadView | null {
  const newest = data.pages.at(-1);
  if (!newest) return null;
  const seen = new Set<string>();
  const replies: ThreadReplyResponse[] = [];
  for (const page of data.pages) {
    for (const reply of page.replies) {
      if (seen.has(reply.id)) continue;
      seen.add(reply.id);
      replies.push(reply);
    }
  }
  replies.sort((a, b) => a.threadSeq - b.threadSeq);
  return { root: newest.root, replies };
}

/**
 * The open thread: the root first, then the replies oldest to newest (as Slack's
 * `conversations.replies`), paged forward by `threadSeq`.
 */
export function useThread(channelId: string, rootId: string) {
  return useInfiniteQuery({
    queryKey: threadQueryKey(channelId, rootId),
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) =>
      await threadsList(
        channelId,
        rootId,
        { afterThreadSeq: String(pageParam), limit: String(THREAD_REPLIES_LIMIT) },
        { signal },
      ),
    getNextPageParam: (page, _pages, pageParam) =>
      page.hasMore ? (page.replies.at(-1)?.threadSeq ?? pageParam) : undefined,
    select: selectThread,
  });
}

/**
 * The root's summary once `reply` is known to exist: `threadSeq` is gapless, so the count is at
 * least the reply's number; the newest reply's author leads the recent repliers. The server's
 * summary (thread read, live event) replaces this guess when it comes.
 */
function summaryWith(
  current: ThreadSummary | undefined,
  reply: ThreadReplyResponse,
): ThreadSummary {
  if (current !== undefined && reply.threadSeq < current.replyCount) return current;
  const others = current?.recentReplierIds.filter((id) => id !== reply.authorId) ?? [];
  return {
    replyCount: reply.threadSeq,
    lastReplyAt: reply.createdAt,
    recentReplierIds:
      reply.deletedAt === null
        ? [reply.authorId, ...others].slice(0, THREAD_RECENT_REPLIERS_LIMIT)
        : (current?.recentReplierIds ?? []),
  };
}

/**
 * Puts the server's copy of a reply into the thread cache, keeping `InfiniteData` intact: an
 * existing copy (same id) is replaced in its page when the server's is not older, a new reply is
 * appended to the last page, and the root's summary on every page counts it (so the panel's
 * count follows an own send at once). Nothing is created when the thread is not cached: the panel
 * reads it fresh when it opens.
 */
export function applyReply(
  queryClient: QueryClient,
  channelId: string,
  reply: ThreadReplyResponse,
): void {
  queryClient.setQueryData<ThreadData>(threadQueryKey(channelId, reply.parentId), (data) => {
    if (!data) return data;
    const { pages } = data;
    for (const [pageIndex, page] of pages.entries()) {
      const index = page.replies.findIndex((item) => item.id === reply.id);
      if (index === -1) continue;
      const current = page.replies[index];
      if (current && current.version > reply.version) return data;
      const replies = [...page.replies];
      replies[index] = reply;
      const next = [...pages];
      next[pageIndex] = { ...page, replies };
      return { ...data, pages: next };
    }
    const counted = pages.map((page) => ({
      ...page,
      root: { ...page.root, thread: summaryWith(page.root.thread, reply) },
    }));
    const last = counted.at(-1);
    // The last page has more after it: the reply belongs past what is loaded and comes with it.
    if (!last || last.hasMore) return { ...data, pages: counted };
    return {
      ...data,
      pages: [...counted.slice(0, -1), { ...last, replies: [...last.replies, reply] }],
    };
  });
}

/**
 * Reads the pages of a cached thread that are not loaded yet, up to its end, and appends them
 * with their `pageParams`: an own reply sent into a long thread lies past what is loaded and
 * must show before its optimistic row goes away.
 */
export async function loadThreadToEnd(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
): Promise<void> {
  const queryKey = threadQueryKey(channelId, rootId);
  for (;;) {
    const data = queryClient.getQueryData<ThreadData>(queryKey);
    const last = data?.pages.at(-1);
    if (!data || !last?.hasMore) return;
    const after = last.replies.at(-1)?.threadSeq ?? data.pageParams.at(-1) ?? 0;
    const page = await threadsList(channelId, rootId, {
      afterThreadSeq: String(after),
      limit: String(THREAD_REPLIES_LIMIT),
    });
    queryClient.setQueryData<ThreadData>(queryKey, (current) =>
      current
        ? {
            pages: [...current.pages, page],
            pageParams: [...current.pageParams, after],
          }
        : current,
    );
    if (page.replies.length === 0) return;
  }
}

/**
 * Applies a mutation answer to the thread cache. A thread read in flight started before the
 * mutation committed and would bring the old copy back, so it is cancelled first (query-core
 * restores the cache it had, and later reads see the new copy).
 */
async function applyAnswer(
  queryClient: QueryClient,
  channelId: string,
  reply: ThreadReplyResponse,
): Promise<void> {
  await queryClient.cancelQueries({ queryKey: threadQueryKey(channelId, reply.parentId) });
  applyReply(queryClient, channelId, reply);
}

/** What a reply send needs: the thread, and the key and text of the logical message. */
export interface SendReplyVariables {
  channelId: string;
  rootId: string;
  clientMsgId: string;
  body: string;
}

/**
 * Sends a reply with the channel composer's guarantees (UL-193): the row is backed up under the
 * thread's draft key before the request, a failure marks it failed with Retry (same key, so the
 * API answers a duplicate with the stored reply), and the ACK confirms it once its canonical copy
 * is in the thread cache.
 */
export function useSendReply() {
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async ({ channelId, rootId, clientMsgId, body }: SendReplyVariables) => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) throw new OfflineError();
      return await threadsCreate(channelId, rootId, { clientMsgId, body });
    },
    onMutate: ({ rootId, clientMsgId, body }) => {
      addPendingChannelSend(threadDraftKey(rootId), {
        clientMsgId,
        body,
        createdAt: Date.now(),
        status: 'pending',
      });
    },
    onSuccess: async (reply, { channelId, rootId }) => {
      await applyAnswer(queryClient, channelId, reply);
      const queryKey = threadQueryKey(channelId, rootId);
      const isCached = () =>
        queryClient
          .getQueryData<ThreadData>(queryKey)
          ?.pages.some((page) => page.replies.some((item) => item.id === reply.id));
      if (queryClient.getQueryData(queryKey) !== undefined && !isCached()) {
        // The reply lies past the loaded pages: load the thread to its end, so the reply shows
        // before its optimistic row goes away. If that fails, read the thread again.
        try {
          await loadThreadToEnd(queryClient, channelId, rootId);
          applyReply(queryClient, channelId, reply);
        } catch {
          await queryClient.invalidateQueries({ queryKey });
        }
      }
      confirmPendingChannelSend(threadDraftKey(rootId), reply.clientMsgId);
    },
    onError: (error, { rootId, clientMsgId }) => {
      failPendingChannelSend(threadDraftKey(rootId), clientMsgId, classifySendError(error));
    },
  });
}

/** Edits one of the caller's replies on the `version` they read; the answer replaces the cached copy. */
export function useEditReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variables: {
      channelId: string;
      rootId: string;
      replyId: string;
      body: string;
      version: number;
    }) =>
      await threadsUpdate(variables.channelId, variables.rootId, variables.replyId, {
        body: variables.body,
        version: variables.version,
      }),
    onSuccess: (reply, { channelId }) => applyAnswer(queryClient, channelId, reply),
  });
}

/** Deletes a reply; the tombstone keeps its place (and its `threadSeq`) in the thread. */
export function useDeleteReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variables: { channelId: string; rootId: string; replyId: string }) =>
      await threadsDelete(variables.channelId, variables.rootId, variables.replyId),
    onSuccess: (reply, { channelId }) => applyAnswer(queryClient, channelId, reply),
  });
}

/** Whether a confirmed reply with this key is already in the thread (the optimistic row hides). */
export function hasReplyWithKey(replies: readonly ThreadReplyResponse[], clientMsgId: string) {
  return replies.some((reply) => keyOf(reply.clientMsgId) === keyOf(clientMsgId));
}

/**
 * Puts a root's thread summary on the root of its cached thread, in every page (each page carries
 * the root as of its read). Like the feed (`applyThreadSummary`), a cached summary with a greater
 * `replyCount` is kept: summaries of concurrent replies can arrive out of order.
 */
export function applyThreadRoot(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
  thread: ThreadSummary,
): void {
  queryClient.setQueryData<ThreadData>(threadQueryKey(channelId, rootId), (data) => {
    if (!data) return data;
    const pages = data.pages.map((page) => {
      const cached = page.root.thread;
      if (cached !== undefined && cached.replyCount > thread.replyCount) return page;
      return { ...page, root: { ...page.root, thread } };
    });
    return { ...data, pages };
  });
}

/**
 * The highest `n` such that replies 1..n are all cached: where a catch-up reads from. A live
 * reply past a dropped one is already cached, so the highest number would skip the hole.
 */
function contiguousThreadSeq(data: ThreadData): number {
  const seen = new Set<number>();
  for (const page of data.pages) {
    for (const reply of page.replies) seen.add(reply.threadSeq);
  }
  let last = 0;
  while (seen.has(last + 1)) last += 1;
  return last;
}

/**
 * Applies a `thread:reply:new` payload (UL-245): the reply goes into its thread's cache when that
 * thread is cached (`applyReply` dedups by `id`; the sender's optimistic row hides by
 * `clientMsgId`, see `hasReplyWithKey`), and the root's summary goes on the root in the thread and
 * in the feed. A root that is not loaded anywhere is left alone. Returns the root id when the reply
 * shows that the cached thread missed earlier replies (a dropped event), so the caller can catch
 * that thread up; otherwise null.
 */
export function applyThreadReplyNewEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): string | null {
  const parsed = ThreadReplyNewEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('thread:reply:new: ignored an invalid payload', parsed.error);
    return null;
  }
  const { reply, thread } = parsed.data;
  if (reply.channelId !== channelId) return null;
  const rootId = reply.parentId;
  const data = queryClient.getQueryData<ThreadData>(threadQueryKey(channelId, rootId));
  // Against the first hole, not the highest number: a reply past a dropped one is cached too, so
  // until the hole is filled every later reply asks for the catch-up again.
  const gap =
    data !== undefined &&
    data.pages.at(-1)?.hasMore === false &&
    reply.threadSeq > contiguousThreadSeq(data) + 1;
  applyReply(queryClient, channelId, reply);
  applyThreadRoot(queryClient, channelId, rootId, thread);
  applyThreadSummary(queryClient, channelId, rootId, thread);
  return gap ? rootId : null;
}

/**
 * Applies a `thread:reply:updated` or `thread:reply:deleted` payload: the cached copy is replaced
 * unless it is newer (`applyReply`). A reply that is not loaded is left alone.
 */
export function applyThreadReplyChangedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = ThreadReplyChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('thread reply change: ignored an invalid payload', parsed.error);
    return;
  }
  const { reply } = parsed.data;
  if (reply.channelId !== channelId) return;
  applyReply(queryClient, channelId, reply);
}

/**
 * Reads what the cached thread missed: every reply after its first hole (`contiguousThreadSeq`),
 * page by page, and the root with its summary as of now. Run after a reconnect (events of the gap
 * were not delivered) and on a `threadSeq` gap in a live event. A thread with unread pages after the cache
 * is complete as far as it goes: those pages come with "load more". An uncached thread has
 * nothing to catch up: the panel reads it fresh.
 */
export async function catchUpThread(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
): Promise<void> {
  const queryKey = threadQueryKey(channelId, rootId);
  const data = queryClient.getQueryData<ThreadData>(queryKey);
  if (!data || data.pages.at(-1)?.hasMore !== false) return;
  let after = contiguousThreadSeq(data);
  for (;;) {
    const page = await threadsList(channelId, rootId, {
      afterThreadSeq: String(after),
      limit: String(THREAD_REPLIES_LIMIT),
    });
    for (const reply of page.replies) applyReply(queryClient, channelId, reply);
    if (page.root.thread !== undefined) {
      applyThreadRoot(queryClient, channelId, rootId, page.root.thread);
      applyThreadSummary(queryClient, channelId, rootId, page.root.thread);
    }
    const next = page.replies.at(-1)?.threadSeq;
    if (!page.hasMore || next === undefined) return;
    after = next;
  }
}

/**
 * The thread events of one open channel (UL-245): they patch the thread caches and the roots'
 * thread lines in the feed, whether or not a thread is open. Unsubscribing removes only these
 * listeners; the session socket stays open.
 */
export function subscribeToThreadEvents(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const onReply = (payload: unknown) => {
    const gapIn = applyThreadReplyNewEvent(queryClient, channelId, payload);
    if (gapIn !== null) void runCatchUp(() => catchUpThread(queryClient, channelId, gapIn));
  };
  const onChanged = (payload: unknown) => {
    applyThreadReplyChangedEvent(queryClient, channelId, payload);
  };
  socket.on(THREAD_REPLY_NEW_EVENT, onReply);
  socket.on(THREAD_REPLY_UPDATED_EVENT, onChanged);
  socket.on(THREAD_REPLY_DELETED_EVENT, onChanged);
  return () => {
    socket.off(THREAD_REPLY_NEW_EVENT, onReply);
    socket.off(THREAD_REPLY_UPDATED_EVENT, onChanged);
    socket.off(THREAD_REPLY_DELETED_EVENT, onChanged);
  };
}

/** Keeps the open channel's threads live (`subscribeToThreadEvents`). */
export function useLiveThreads(channelId: string): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToThreadEvents(channelId, queryClient, getSocket()),
    [channelId, queryClient],
  );
}

/**
 * Catches the open thread up when the panel opens on a live socket, and on every reconnect
 * (`registerCatchUp`): the transport runs it on each `connect` and keeps the tab in `syncing`
 * until it settles. Closing the panel unregisters it.
 */
export function useThreadCatchUp(channelId: string, rootId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const unregister = registerCatchUp(() => catchUpThread(queryClient, channelId, rootId));
    // A thread reopened from the cache missed the events sent while it was closed (or while its
    // channel was not open): read what came after it, quietly, as a channel does when it opens.
    if (getSocket().connected) {
      void runCatchUp(() => catchUpThread(queryClient, channelId, rootId));
    }
    return unregister;
  }, [channelId, rootId, queryClient]);
}
