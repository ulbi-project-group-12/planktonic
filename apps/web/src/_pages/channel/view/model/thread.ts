import { useEffect } from 'react';
import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryClient,
  type QueryKey,
  replaceEqualDeep,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import {
  type GetThreadResponse,
  isStaleCopy,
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
  hasApiStatus,
  beginPartialRead,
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
import {
  ChangesLostError,
  followMessageChanges,
  followRead,
  keepReadOnlyFields,
  type MessageCopy,
  type NewMessageTask,
  noteMessageChange,
  onMessageChange,
  onMessageTask,
  type QueryRead,
  READ_CHANGES_LIMIT,
  readUnderWay,
  withNewerCopies,
  withTask,
} from './message-copies';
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
  return { root: newestRoot(newest.root, data.pages), replies };
}

/**
 * The newest copy of the root among one just read, those of the cached `pages` and `changes`, with
 * the newest summary: a count never goes back. Of equal ones the one just read is taken.
 */
function newestRoot(
  read: MessageResponse,
  pages: readonly GetThreadResponse[],
  changes: readonly MessageCopy[] = [],
): MessageResponse {
  const cached = pages.map((page) => page.root);
  const [root = read] = withNewerCopies([read], cached, changes);
  let { thread } = read;
  for (const { thread: other } of cached) {
    if (other && other.replyCount > (thread?.replyCount ?? 0)) thread = other;
  }
  return thread === root.thread ? root : { ...root, thread };
}

/**
 * A page with the tasks made from its root while it was being read: the api may have read it before.
 * Only those: a plaque that an older read had can belong to a task that is gone.
 */
function withRootTasks(page: GetThreadResponse, tasks: readonly NewMessageTask[]) {
  const root = tasks.reduce(
    (copy, { messageId, task }) => (messageId === copy.id ? withTask(copy, task) : copy),
    page.root,
  );
  return root === page.root ? page : { ...page, root };
}

const repliesOf = (pages: readonly GetThreadResponse[]) => pages.flatMap((page) => page.replies);

/** `pages` without the replies in `taken`, which another page holds. */
function without(pages: GetThreadResponse[], taken: readonly ThreadReplyResponse[]) {
  const ids = new Set(taken.map((reply) => reply.id));
  return pages.map((page) => ({
    ...page,
    replies: page.replies.filter((reply) => !ids.has(reply.id)),
  }));
}

/**
 * Adds a page that was read from `after` on to what is cached now. Of every message the newest copy
 * stays, of equal ones the server's. Two reads can bring the same page: it is there once.
 */
function addPage(
  data: ThreadData,
  page: GetThreadResponse,
  after: number,
  changes: readonly MessageCopy[],
): ThreadData {
  const root = newestRoot(page.root, data.pages, changes);
  const replies = withNewerCopies(page.replies, repliesOf(data.pages), changes);
  const pages = without(data.pages, replies);
  const pageParams = [...data.pageParams];
  const index = pageParams.indexOf(after);
  const same = pages[index];
  if (same) {
    // What the cached one has besides came after this answer was read.
    pages[index] = { ...page, replies: [...replies, ...same.replies] };
  } else {
    pages.push({ ...page, replies });
    pageParams.push(after);
  }
  return { pages: pages.map((item) => ({ ...item, root })), pageParams };
}

/**
 * The result of a read by the query (`incoming`) with what the cache (`current`) has got since the
 * read began, which it would replace. "Load more" brings one page and the cached ones as they were
 * when it was asked for. A write into the cache by hand comes here too and stays as it is.
 */
function mergeRead(
  current: ThreadData | undefined,
  incoming: ThreadData,
  read: QueryRead,
): ThreadData {
  const last = incoming.pages.at(-1);
  if (!last || !read.pages.has(last)) return incoming;
  const changes = read.changes();
  if (current && !incoming.pages.every((page) => read.pages.has(page))) {
    return addPage(current, last, incoming.pageParams.at(-1) ?? 0, changes);
  }
  const cached = current?.pages ?? [];
  const root = newestRoot(last.root, [...cached, ...incoming.pages], changes);
  const known = repliesOf(cached);
  const pages = incoming.pages.map((page) => ({
    ...page,
    replies: withNewerCopies(page.replies, known, changes),
  }));
  const extra = without(cached, repliesOf(pages));
  // What another read has added meanwhile stays, and so does what has come by events, unless the
  // thread goes on after this read: then that is still to be loaded.
  const later = last.hasMore ? extra.slice(pages.length) : [];
  const end = pages.at(-1);
  if (end && !last.hasMore) end.replies = [...end.replies, ...repliesOf(extra)];
  return {
    pages: [...pages, ...later].map((page) => ({ ...page, root })),
    pageParams: [
      ...incoming.pageParams,
      ...(last.hasMore ? (current?.pageParams.slice(pages.length) ?? []) : []),
    ],
  };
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
  const loaded = contiguousThreadSeq(pages.flatMap((page) => page.replies));
  // From the first hole: a live reply can stand past the end of its page.
  if (last.hasMore) return loaded;
  const known = Math.max(...pages.map((page) => page.root.thread?.replyCount ?? 0));
  // A page after the first that brought nothing: asking again would never end. With less loaded than
  // it started from, a re-read has left a hole before it, and that is still to be read.
  const isStuck = pages.length > 1 && loaded === lastPageParam;
  return known > loaded && !isStuck ? loaded : undefined;
}

/** The api refused the thread: it is gone, or the reader may not see it any more. */
function isThreadRefusal(error: unknown): boolean {
  return hasApiStatus(error, 403) || hasApiStatus(error, 404);
}

/** The threads a refusal has taken out of the cache, whatever the reads after it have met. */
const clearedThreads = new WeakSet<object>();

/**
 * Takes a refused thread out of the cache. With no pages there, nothing that comes late (an event, a
 * root's summary, the answer to an own reply or to an older read) can bring it back to the screen:
 * only a later read of the whole thread does.
 */
function dropRefusedThread(queryClient: QueryClient, queryKey: QueryKey, error: unknown): void {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return;
  clearedThreads.add(query);
  query.setState({ data: undefined, status: 'error', error: error as Error });
}

/** The same for a refusal that a read outside the query has met: the query then asks for itself. */
function refuseThread(queryClient: QueryClient, queryKey: QueryKey, error: unknown): void {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return;
  // Its read on the way was asked before the refusal.
  void query.cancel({ silent: true });
  query.setState({ fetchStatus: 'idle' });
  dropRefusedThread(queryClient, queryKey, error);
  void queryClient.invalidateQueries({ queryKey, exact: true });
}

/** Whether the thread was refused and no read has succeeded since: one that does brings its pages. */
function isCleared(queryClient: QueryClient, channelId: string, rootId: string): boolean {
  const query = queryClient.getQueryCache().find({ queryKey: threadQueryKey(channelId, rootId) });
  return query !== undefined && query.state.data === undefined && clearedThreads.has(query);
}

/** Whether a changed message is the root of this thread or a reply in it. */
const isInThread = (rootId: string) => (message: MessageCopy) =>
  message.id === rootId || ('parentId' in message && message.parentId === rootId);

/**
 * Reads one page outside the thread's query. `take` puts it into the cache with what was edited or
 * deleted while it was on its way. Returns null, with nothing taken, once the session has ended, and
 * fails when more has changed than it remembers.
 */
async function readPage(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
  { after, limit }: { after: number; limit: number },
  take: (page: GetThreadResponse, changes: readonly MessageCopy[]) => void,
): Promise<GetThreadResponse | null> {
  const stamp = getSessionStamp();
  const followed = followMessageChanges(queryClient, channelId, {
    isWanted: isInThread(rootId),
    limit: READ_CHANGES_LIMIT,
  });
  try {
    const page = await threadsList(channelId, rootId, {
      afterThreadSeq: String(after),
      limit: String(limit),
    });
    // A late page must not reach the next account.
    if (stamp !== getSessionStamp()) return null;
    if (followed.isCut()) {
      void queryClient.invalidateQueries({ queryKey: threadQueryKey(channelId, rootId) });
      throw new ChangesLostError();
    }
    take(withRootTasks(page, followed.tasks()), followed.changes());
    return page;
  } catch (error) {
    if (stamp === getSessionStamp() && isThreadRefusal(error)) {
      refuseThread(queryClient, threadQueryKey(channelId, rootId), error);
    }
    throw error;
  } finally {
    followed.stop();
  }
}

/** The query of `useThread`. Exported for its tests. */
export function threadQuery(queryClient: QueryClient, channelId: string, rootId: string) {
  const queryKey = threadQueryKey(channelId, rootId);
  return infiniteQueryOptions({
    queryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const read = followRead(queryClient, queryKey, signal, channelId, isInThread(rootId));
      const page = await threadsList(
        channelId,
        rootId,
        { afterThreadSeq: String(pageParam), limit: String(THREAD_REPLIES_LIMIT) },
        { signal },
      ).catch((error: unknown) => {
        // Not for a read that was given up: another one has taken its place, or another session.
        if (!signal.aborted && isThreadRefusal(error)) {
          dropRefusedThread(queryClient, queryKey, error);
        }
        throw error;
      });
      return read.take(page);
    },
    structuralSharing: (previous, next) => {
      // The observer shares the selected thread here too.
      const read =
        next && typeof next === 'object' && 'pages' in next
          ? readUnderWay(queryClient, queryKey)
          : undefined;
      if (!read) return replaceEqualDeep(previous, next);
      const merged = mergeRead(previous as ThreadData | undefined, next as ThreadData, read);
      const pages = merged.pages.map((page) => withRootTasks(page, read.tasks()));
      return replaceEqualDeep(previous, { ...merged, pages });
    },
    getNextPageParam: (_page, pages, pageParam) => nextThreadSeq(pages, pageParam),
    select: selectThread,
  });
}

/**
 * The open thread: the root first, then the replies oldest to newest (as Slack's
 * `conversations.replies`), paged forward by `threadSeq`.
 */
export function useThread(channelId: string, rootId: string) {
  return useInfiniteQuery(threadQuery(useQueryClient(), channelId, rootId));
}

/**
 * Whether the thread is not available to the reader, by `error`, the one `useThread` has now. While
 * it is asked for again there is none, and the last answer holds.
 */
export function useThreadUnavailable(channelId: string, rootId: string, error: unknown): boolean {
  const cleared = isCleared(useQueryClient(), channelId, rootId);
  return error ? isThreadRefusal(error) : cleared;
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
 * reads it fresh when it opens. A copy from an event or an answer has no task plaques and keeps the
 * cached ones; one from a thread read (`fromRead`) has them all.
 */
export function applyReply(
  queryClient: QueryClient,
  channelId: string,
  reply: ThreadReplyResponse,
  fromRead = false,
): void {
  queryClient.setQueryData<ThreadData>(threadQueryKey(channelId, reply.parentId), (data) => {
    if (!data) return data;
    const { pages } = data;
    for (const [pageIndex, page] of pages.entries()) {
      const index = page.replies.findIndex((item) => item.id === reply.id);
      if (index === -1) continue;
      const current = page.replies[index];
      if (!current || isStaleCopy(current, reply)) return data;
      const replies = [...page.replies];
      replies[index] = fromRead ? reply : keepReadOnlyFields(current, reply);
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
  for (;;) {
    const data = queryClient.getQueryData<ThreadData>(queryKey);
    const after = data && nextThreadSeq(data.pages, data.pageParams.at(-1) ?? 0);
    if (after === undefined) return;
    const page = await readPage(
      queryClient,
      channelId,
      rootId,
      { after, limit: THREAD_REPLIES_LIMIT },
      (read, changes) => {
        queryClient.setQueryData<ThreadData>(
          queryKey,
          (current) => current && addPage(current, read, after, changes),
        );
      },
    );
    if (!page || page.replies.length === 0) return;
  }
}

/**
 * Applies the server's copy of a changed reply. A read in flight may be older: it is told, and goes
 * on, since a first read or "Load more" brings what nothing else would.
 */
function applyChange(queryClient: QueryClient, channelId: string, reply: ThreadReplyResponse) {
  noteMessageChange(queryClient, channelId, reply);
  applyReply(queryClient, channelId, reply);
}

/**
 * Applies a mutation answer, unless the session it was sent in (`stamp`) has ended. Exported for
 * its tests.
 */
export function applyAnswer(
  queryClient: QueryClient,
  channelId: string,
  reply: ThreadReplyResponse,
  stamp: string,
): boolean {
  if (stamp !== getSessionStamp()) return false;
  applyChange(queryClient, channelId, reply);
  return true;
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
      return getSessionStamp();
    },
    onSuccess: async (reply, { channelId, rootId }, stamp) => {
      if (!applyAnswer(queryClient, channelId, reply, stamp)) return;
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
          if (stamp !== getSessionStamp()) return;
          applyReply(queryClient, channelId, reply);
        } catch {
          if (stamp !== getSessionStamp()) return;
          await queryClient.invalidateQueries({ queryKey });
        }
      }
      confirmPendingChannelSend(threadDraftKey(rootId), reply.clientMsgId);
    },
    onError: (error, { rootId, clientMsgId }, stamp) => {
      if (stamp !== getSessionStamp()) return;
      failPendingChannelSend(threadDraftKey(rootId), clientMsgId, classifySendError(error));
    },
  });
}

/** Edits one of the caller's replies on the `version` they read; the answer replaces the cached copy. */
export function useEditReply() {
  const queryClient = useQueryClient();
  return useMutation({
    // As `useEditMessage`: a paused one would go out even after its edit was cancelled.
    networkMode: 'always',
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
    onMutate: () => getSessionStamp(),
    onSuccess: (reply, { channelId }, stamp) => {
      applyAnswer(queryClient, channelId, reply, stamp);
    },
  });
}

/** The cached copy of a reply, live events included. */
export function getCachedReply(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
  replyId: string,
): ThreadReplyResponse | null {
  const data = queryClient.getQueryData<ThreadData>(threadQueryKey(channelId, rootId));
  return data?.pages.flatMap((page) => page.replies).find(({ id }) => id === replyId) ?? null;
}

/** Deletes a reply; the tombstone keeps its place (and its `threadSeq`) in the thread. */
export function useDeleteReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (variables: { channelId: string; rootId: string; replyId: string }) =>
      await threadsDelete(variables.channelId, variables.rootId, variables.replyId),
    onMutate: () => getSessionStamp(),
    onSuccess: (reply, { channelId }, stamp) => {
      applyAnswer(queryClient, channelId, reply, stamp);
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

/** Changes the root on every page of its cached thread. A thread that is not cached is left alone. */
function updateRoot(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
  update: (root: MessageResponse, pages: readonly GetThreadResponse[]) => MessageResponse,
): void {
  queryClient.setQueryData<ThreadData>(threadQueryKey(channelId, rootId), (data) => {
    if (!data) return data;
    const pages = data.pages.map((page) => ({ ...page, root: update(page.root, data.pages) }));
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
 * event), it came during the thread's first read, which may not have it, or the thread was refused
 * and may be open to the reader again. Otherwise null.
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
      ? firstReadOf(queryClient, channelId, rootId) !== undefined ||
        isCleared(queryClient, channelId, rootId)
      : data.pages.at(-1)?.hasMore === false && reply.threadSeq > loadedThreadSeq(data) + 1;
  applyReply(queryClient, channelId, reply);
  applyThreadRoot(queryClient, channelId, rootId, thread);
  applyThreadSummary(queryClient, channelId, rootId, thread);
  return gap ? rootId : null;
}

/**
 * Applies a `thread:reply:updated` or `thread:reply:deleted` payload: the cached copy is replaced
 * unless it is newer (`applyReply`). A reply that is not loaded goes in as a new one does; a read
 * that is on its way and may bring it is told.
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
  applyChange(queryClient, channelId, reply);
}

/**
 * Reads what the cached thread missed: every reply after its first hole (`contiguousThreadSeq`),
 * page by page, and the root with its summary as of now. Run after a reconnect (events of the gap
 * were not delivered) and on a `threadSeq` gap in a live event. A thread with unread pages after the
 * cache is complete as far as it goes: those pages come with "load more", and only the root's
 * summary is read, so that a page already on its way is not taken for the end. A first read on its
 * way is waited for: it may be older than what was missed. An uncached thread has nothing to catch
 * up: the panel reads it fresh. A refused one is read again, if it is open.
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
  if (!data) {
    if (isCleared(queryClient, channelId, rootId)) {
      await queryClient.invalidateQueries({ queryKey, exact: true });
    }
    return;
  }
  const isLoaded = data.pages.at(-1)?.hasMore === false;
  let after = loadedThreadSeq(data);
  for (;;) {
    const page = await readPage(
      queryClient,
      channelId,
      rootId,
      { after, limit: isLoaded ? THREAD_REPLIES_LIMIT : 1 },
      (read, changes) => {
        if (isLoaded) {
          for (const reply of withNewerCopies(read.replies, [], changes)) {
            applyReply(queryClient, channelId, reply, true);
          }
        }
        updateRoot(queryClient, channelId, rootId, (_root, pages) =>
          newestRoot(read.root, pages, changes),
        );
        if (read.root.thread !== undefined) {
          applyThreadSummary(queryClient, channelId, rootId, read.root.thread);
        }
      },
    );
    if (!page) return;
    const next = page.replies.at(-1)?.threadSeq;
    if (!isLoaded || !page.hasMore || next === undefined) return;
    after = next;
  }
}

/**
 * The same for an open thread whose cached pages may be in doubt after a connect (UL-1120): what was
 * missed has been read, which ends the doubt. A thread that is hidden by then, or could not be
 * caught up, is read whole.
 */
async function catchUpOpenThread(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
): Promise<void> {
  const read = beginPartialRead(queryClient, threadQueryKey(channelId, rootId));
  try {
    await catchUpThread(queryClient, channelId, rootId);
  } catch (error) {
    if (!read.isInDoubt()) throw error;
    await read.readWhole();
    return;
  }
  if (!read.confirm()) await read.readWhole();
}

/**
 * The thread events of one open channel (UL-245): they patch the thread caches and the roots'
 * thread lines in the feed, whether or not a thread is open. An edit or a delete of a root, which the
 * feed hears, reaches its cached thread too. Unsubscribing removes only these listeners; the session
 * socket stays open.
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
  const unfollowRoots = onMessageChange(queryClient, channelId, (message) => {
    updateRoot(queryClient, channelId, message.id, (root) =>
      isStaleCopy(root, message) ? root : keepReadOnlyFields(root, { ...message, seq: root.seq }),
    );
  });
  const unfollowTasks = onMessageTask(queryClient, channelId, ({ messageId, task }) => {
    updateRoot(queryClient, channelId, messageId, (root) => withTask(root, task));
  });
  return () => {
    unfollowRoots();
    unfollowTasks();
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
    const unregister = registerCatchUp(async () => {
      // As for the feed: once the doubt about what is cached has begun.
      await Promise.resolve();
      await catchUpOpenThread(queryClient, channelId, rootId);
    });
    // A thread reopened from the cache missed the events sent while it was closed (or while its
    // channel was not open): read what came after it, quietly, as a channel does when it opens.
    const isCached = queryClient.getQueryData(threadQueryKey(channelId, rootId)) !== undefined;
    if (isCached && getSocket().connected) {
      void runCatchUp(() => catchUpOpenThread(queryClient, channelId, rootId));
    }
    return unregister;
  }, [channelId, rootId, queryClient]);
}
