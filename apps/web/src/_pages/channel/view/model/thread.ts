import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import type { GetThreadResponse, MessageResponse, ThreadReplyResponse } from '@app/contracts';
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
      (await threadsList(
        channelId,
        rootId,
        { afterThreadSeq: String(pageParam), limit: String(THREAD_REPLIES_LIMIT) },
        { signal },
      )),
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
      return (await threadsCreate(channelId, rootId, { clientMsgId, body }));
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
      (await threadsUpdate(variables.channelId, variables.rootId, variables.replyId, {
        body: variables.body,
        version: variables.version,
      })),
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
      (await threadsDelete(
        variables.channelId,
        variables.rootId,
        variables.replyId,
      )),
    onSuccess: (reply, { channelId }) => {
      applyReply(queryClient, channelId, reply);
    },
  });
}

/** Whether a confirmed reply with this key is already in the thread (the optimistic row hides). */
export function hasReplyWithKey(replies: readonly ThreadReplyResponse[], clientMsgId: string) {
  return replies.some((reply) => keyOf(reply.clientMsgId) === keyOf(clientMsgId));
}
