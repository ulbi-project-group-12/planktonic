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
 * The open thread is UI state (architecture §3.3), kept in Zustand outside the URL. It belongs to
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
 * Puts the server's copy of a reply into the thread cache, keeping `InfiniteData` intact: an
 * existing copy (same id) is replaced in its page when the server's is not older, a new reply is
 * appended to the last page. Nothing is created when the thread is not cached: the panel reads it
 * fresh when it opens.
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
    const last = pages.at(-1);
    // The last page has more after it: the reply belongs past what is loaded and comes with it.
    if (!last || last.hasMore) return data;
    return {
      ...data,
      pages: [...pages.slice(0, -1), { ...last, replies: [...last.replies, reply] }],
    };
  });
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
    onSuccess: (reply, { channelId, rootId }) => {
      applyReply(queryClient, channelId, reply);
      const data = queryClient.getQueryData<ThreadData>(threadQueryKey(channelId, rootId));
      const cached = data?.pages.some((page) => page.replies.some((item) => item.id === reply.id));
      if (cached || !data) {
        confirmPendingChannelSend(threadDraftKey(rootId), reply.clientMsgId);
      } else {
        // The reply lies past the loaded pages: read the thread again, then let it confirm.
        void queryClient
          .invalidateQueries({ queryKey: threadQueryKey(channelId, rootId) })
          .then(() => {
            confirmPendingChannelSend(threadDraftKey(rootId), reply.clientMsgId);
          });
      }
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
    onSuccess: (reply, { channelId }) => {
      applyReply(queryClient, channelId, reply);
    },
  });
}

/** Deletes a reply; the tombstone keeps its place (and its `threadSeq`) in the thread. */
export function useDeleteReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variables: { channelId: string; rootId: string; replyId: string }) =>
      await threadsDelete(variables.channelId, variables.rootId, variables.replyId),
    onSuccess: (reply, { channelId }) => {
      applyReply(queryClient, channelId, reply);
    },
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

/** The highest `threadSeq` in the cached thread, or 0 for none. */
function lastThreadSeq(data: ThreadData): number {
  let last = 0;
  for (const page of data.pages) {
    for (const reply of page.replies) last = Math.max(last, reply.threadSeq);
  }
  return last;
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
  const gap =
    data !== undefined &&
    data.pages.at(-1)?.hasMore === false &&
    reply.threadSeq > lastThreadSeq(data) + 1;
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
 * Catches the open thread up on every reconnect (`registerCatchUp`): the transport runs it on each
 * `connect` and keeps the tab in `syncing` until it settles. Closing the panel unregisters it.
 */
export function useThreadCatchUp(channelId: string, rootId: string): void {
  const queryClient = useQueryClient();
  useEffect(
    () => registerCatchUp(() => catchUpThread(queryClient, channelId, rootId)),
    [channelId, rootId, queryClient],
  );
}
