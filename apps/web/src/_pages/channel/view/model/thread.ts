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
  getSessionStamp,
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

/**
 * The root, as of the newest page read and with the newest summary known, and the replies of all
 * pages, oldest first, each once.
 */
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
  return { root: withNewestSummary(newest, data.pages).root, replies };
}

/** `page` with the newest summary of `pages` if its own is older: a count never goes back. */
function withNewestSummary(
  page: GetThreadResponse,
  pages: readonly GetThreadResponse[],
): GetThreadResponse {
  let newest = page.root.thread;
  for (const { root } of pages) {
    if (root.thread && root.thread.replyCount > (newest?.replyCount ?? 0)) newest = root.thread;
  }
  return newest === page.root.thread ? page : { ...page, root: { ...page.root, thread: newest } };
}

/** A page read from the server, with what the cache already has past its end. */
function withNewerReplies(
  page: GetThreadResponse,
  cached: readonly GetThreadResponse[],
  pageParam: number,
): GetThreadResponse {
  const counted = withNewestSummary(page, cached);
  if (page.hasMore) return counted;
  const end = page.replies.at(-1)?.threadSeq ?? pageParam;
  const newer = cached.flatMap(({ replies }) => replies.filter((reply) => reply.threadSeq > end));
  return { ...counted, replies: [...counted.replies, ...newer] };
}

/**
 * The highest `n` such that replies 1..n are all there: `threadSeq` is gapless. A live reply past a
 * dropped one can be there too, so the highest number would skip the hole.
 */
export function contiguousThreadSeq(replies: readonly ThreadReplyResponse[]): number {
  const seen = new Set(replies.map((reply) => reply.threadSeq));
  let last = 0;
  while (seen.has(last + 1)) last += 1;
  return last;
}

/**
 * The `afterThreadSeq` to read on from, or undefined at the end of the thread. The last page's
 * `hasMore` is as old as its read: a reply that came by an event while that page was on its way is
 * not in it, and only the root's count tells that there is more.
 */
function nextThreadSeq(
  pages: readonly GetThreadResponse[],
  lastPageParam: number,
): number | undefined {
  const last = pages.at(-1);
  if (!last) return undefined;
  if (last.hasMore) return last.replies.at(-1)?.threadSeq ?? lastPageParam;
  const loaded = contiguousThreadSeq(pages.flatMap((page) => page.replies));
  const known = Math.max(...pages.map((page) => page.root.thread?.replyCount ?? 0));
  // A page after the first that brought nothing: asking again would never end. With less loaded than
  // it started from, a re-read has left a hole before it, and that is still to be read.
  const isStuck = pages.length > 1 && loaded === lastPageParam;
  return known > loaded && !isStuck ? loaded : undefined;
}

/**
 * The open thread: the root first, then the replies oldest to newest (as Slack's
 * `conversations.replies`), paged forward by `threadSeq`.
 */
export function useThread(channelId: string, rootId: string) {
  return useInfiniteQuery({
    queryKey: threadQueryKey(channelId, rootId),
    initialPageParam: 0,
    queryFn: async ({ client, pageParam, signal }) => {
      const page = await threadsList(
        channelId,
        rootId,
        { afterThreadSeq: String(pageParam), limit: String(THREAD_REPLIES_LIMIT) },
        { signal },
      );
      // The result replaces the cached pages, and with them what events have brought since.
      const cached = client.getQueryData<ThreadData>(threadQueryKey(channelId, rootId));
      return cached ? withNewerReplies(page, cached.pages, pageParam) : page;
    },
    getNextPageParam: (_page, pages, pageParam) => nextThreadSeq(pages, pageParam),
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
 * with their `pageParams`. The end is the newest reply this client knows of, also one that came by
 * an event during the read (`nextThreadSeq`). An own reply sent into a long thread lies past what
 * is loaded and must show before its optimistic row goes away.
 */
export async function loadThreadToEnd(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
): Promise<void> {
  const queryKey = threadQueryKey(channelId, rootId);
  const stamp = getSessionStamp();
  for (;;) {
    const data = queryClient.getQueryData<ThreadData>(queryKey);
    const after = data && nextThreadSeq(data.pages, data.pageParams.at(-1) ?? 0);
    if (after === undefined) return;
    const page = await threadsList(channelId, rootId, {
      afterThreadSeq: String(after),
      limit: String(THREAD_REPLIES_LIMIT),
    });
    // A late page must not reach the next account.
    if (stamp !== getSessionStamp()) return;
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
        const stamp = getSessionStamp();
        try {
          await loadThreadToEnd(queryClient, channelId, rootId);
          if (stamp === getSessionStamp()) applyReply(queryClient, channelId, reply);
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

const loadedThreadSeq = (data: ThreadData) =>
  contiguousThreadSeq(data.pages.flatMap((page) => page.replies));

/** The first read of a thread while it is on its way: there is no cache for an event to go into. */
function firstReadOf(queryClient: QueryClient, channelId: string, rootId: string) {
  const query = queryClient
    .getQueryCache()
    .find<ThreadData>({ queryKey: threadQueryKey(channelId, rootId) });
  return query?.state.data === undefined && query?.state.fetchStatus === 'fetching'
    ? query.promise
    : undefined;
}

/**
 * Applies a `thread:reply:new` payload (UL-245): the reply goes into its thread's cache when that
 * thread is cached (`applyReply` dedups by `id`; the sender's optimistic row hides by
 * `clientMsgId`, see `hasReplyWithKey`), and the root's summary goes on the root in the thread and
 * in the feed. A root that is not loaded anywhere is left alone. Returns the root id when the caller
 * has to catch that thread up: the reply shows that the cached thread missed earlier ones (a dropped
 * event), or it came during the thread's first read, which may not have it. Otherwise null.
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
    data === undefined
      ? firstReadOf(queryClient, channelId, rootId) !== undefined
      : data.pages.at(-1)?.hasMore === false && reply.threadSeq > loadedThreadSeq(data) + 1;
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
 * were not delivered) and on a `threadSeq` gap in a live event. A thread with unread pages after the
 * cache is complete as far as it goes: those pages come with "load more", and only the root's
 * summary is read, so that a page already on its way is not taken for the end. A first read on its
 * way is waited for: it may be older than what was missed. An uncached thread has nothing to catch
 * up: the panel reads it fresh.
 */
export async function catchUpThread(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
): Promise<void> {
  const queryKey = threadQueryKey(channelId, rootId);
  const stamp = getSessionStamp();
  // A read that fails shows its own error, with Retry.
  await firstReadOf(queryClient, channelId, rootId)?.catch(() => undefined);
  if (stamp !== getSessionStamp()) return;
  const data = queryClient.getQueryData<ThreadData>(queryKey);
  if (!data) return;
  const isLoaded = data.pages.at(-1)?.hasMore === false;
  let after = loadedThreadSeq(data);
  for (;;) {
    const page = await threadsList(channelId, rootId, {
      afterThreadSeq: String(after),
      limit: String(isLoaded ? THREAD_REPLIES_LIMIT : 1),
    });
    // A late page must not reach the next account.
    if (stamp !== getSessionStamp()) return;
    if (isLoaded) {
      for (const reply of page.replies) applyReply(queryClient, channelId, reply);
    }
    if (page.root.thread !== undefined) {
      applyThreadRoot(queryClient, channelId, rootId, page.root.thread);
      applyThreadSummary(queryClient, channelId, rootId, page.root.thread);
    }
    const next = page.replies.at(-1)?.threadSeq;
    if (!isLoaded || !page.hasMore || next === undefined) return;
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
    const isCached = queryClient.getQueryData(threadQueryKey(channelId, rootId)) !== undefined;
    if (isCached && getSocket().connected) {
      void runCatchUp(() => catchUpThread(queryClient, channelId, rootId));
    }
    return unregister;
  }, [channelId, rootId, queryClient]);
}
