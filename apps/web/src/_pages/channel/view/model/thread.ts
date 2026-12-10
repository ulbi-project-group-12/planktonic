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
  type ThreadReplyResponse,
  type ThreadSummary,
} from '@app/contracts';
import {
  getSessionGeneration,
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
