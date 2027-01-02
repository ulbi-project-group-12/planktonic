import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import {
  focusManager,
  type InfiniteData,
  type QueryClient,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  catchUp,
  FILE_READY_EVENT,
  FileReadyEvent,
  isSeqGap,
  isStaleCopy,
  maxSeq,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  mergeMessages,
  MessageDeletedEvent,
  MESSAGES_PAGE_LIMIT,
  MessageNewEvent,
  type MessageResponse,
  type MessageTask,
  MessageUpdatedEvent,
  resetFeed,
  syncedSeq,
  type ThreadSummary,
  TASK_CREATED_EVENT,
  TASK_UPDATED_EVENT,
  TaskCreatedEvent,
  TaskUpdatedEvent,
} from '@app/contracts';
import {
  beginPartialRead,
  registerCatchUp,
  runCatchUp,
  syncWith,
  type AppSocket,
  getApiErrorCode,
  getChannelGetByIdQueryKey,
  getMessagesListQueryKey,
  getSessionStamp,
  getSocket,
  type MessagesList200,
  messagesCreate,
  messagesList,
  type MessagesUpdateMutationVariables,
  useAuthMe,
  useMessagesCreate,
  useMessagesUpdate,
  type MessagesDeleteMutationVariables,
  useMessagesDelete,
} from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import { invalidateChannelDetail } from '@/entities/channel';
import { markFileSettled } from '@/entities/message';
import {
  addPendingChannelSend,
  confirmFromFeed,
  confirmPendingChannelSend,
  failPendingChannelSend,
  getPendingChannelSend,
  giveBackUnsent,
  hasPendingChannelSend,
  noteSendAnswered,
  removePendingChannelSend,
} from './composer-drafts';
import {
  noteMessageTask,
  withTask,
  followMessageChanges,
  followRead,
  keepReadOnlyFields,
  reactionMoment,
  READ_CHANGES_LIMIT,
  readUnderWay,
  withNewerCopies,
  withNewerPages,
} from './message-copies';
import { getNewMessagesStore, isUnseenMessage } from './new-messages';
import { patchUnreadWindows } from './unread-window';
import { classifySendError, isMessageOf, keyOf, OfflineError } from './outgoing-messages';

/** Number of messages requested for one page. */
export const CHANNEL_MESSAGES_LIMIT = 50;
export const CHANNEL_MESSAGES_MAX_PAGES = 10;

/**
 * How long the client waits for the answer to a message send. Generous on purpose: a slow mobile
 * network or a token refresh in front of the POST must not turn a send that is about to land into
 * a failure. After it the newest page is read to settle the outcome (`findStoredSend`).
 */
export const SEND_TIMEOUT_MS = 20_000;
/** How long the outcome check after a lost send answer may take. */
const SEND_CHECK_TIMEOUT_MS = 5_000;

const historyParams = { limit: String(CHANNEL_MESSAGES_LIMIT) } as const;

// Each page stores its first row's index relative to the live page at the start of the session.
type ChannelMessagesPage = MessagesList200 & { offset?: number };
interface HistoryCursor {
  beforeSeq: string;
  endOffset: number;
  limit?: number;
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

/**
 * Looks for this client's send on the channel's newest page after its answer was lost (a timeout,
 * a dropped connection, a 5xx from a proxy): the server may have stored the message all the same.
 * Returns the canonical message, or `undefined` when it is not there or the check itself failed.
 */
async function findStoredSend(
  channelId: string,
  clientMsgId: string,
  currentUserId: string | undefined,
): Promise<MessageResponse | undefined> {
  // Without a known author a foreign message reusing the key could pass for this send: the row
  // stays failed with Retry instead (the API deduplicates by author and key).
  if (currentUserId === undefined) return undefined;
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  // The bound covers the whole check, including a token refresh after a 401, which the request
  // signal cannot cancel.
  const timeout = new Promise<undefined>((resolve) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, SEND_CHECK_TIMEOUT_MS);
  });
  try {
    const page = await Promise.race([
      messagesList(channelId, historyParams, { signal: controller.signal }),
      timeout,
    ]);
    if (!page) return undefined;
    const key = keyOf(clientMsgId);
    const row = getPendingChannelSend(channelId, clientMsgId);
    return page.messages.find(
      (message) =>
        keyOf(message.clientMsgId) === key &&
        message.authorId === currentUserId &&
        (row === undefined || isMessageOf(message, row)),
    );
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeoutId);
  }
}

function selectMessages(data: ChannelMessagesData) {
  return {
    messages: data.pages.toReversed().flatMap((page) => page.messages),
    offset: data.pages.at(-1)?.offset ?? 0,
    isViewingHistory: isViewingHistory(data),
  };
}

/** `page` as pages a refetch can read whole, the newest first. `olderCursor` of each reads the next. */
function cutPage(page: ChannelMessagesPage): ChannelMessagesPage[] {
  const offset = page.offset ?? 0;
  const pages: ChannelMessagesPage[] = [];
  for (let end = page.messages.length; end > 0; end -= CHANNEL_MESSAGES_LIMIT) {
    const start = Math.max(0, end - CHANNEL_MESSAGES_LIMIT);
    pages.push({
      messages: page.messages.slice(start, end),
      offset: offset + start,
      hasMore: start > 0 || page.hasMore,
    });
  }
  return pages;
}

function cursorsAfter(pages: readonly ChannelMessagesPage[]): HistoryCursor[] {
  return pages.slice(0, -1).flatMap((page) => olderCursor(page) ?? []);
}

// A live page can receive messages beyond one server page. Roll over in batches so an open
// channel stays bounded even when the user has loaded history and keeps receiving messages.
function splitLivePage(data: ChannelMessagesData): ChannelMessagesData {
  const [live, ...history] = data.pages;
  if (!live || isViewingHistory(data) || live.messages.length < 2 * CHANNEL_MESSAGES_LIMIT) {
    return data;
  }

  const pages = cutPage(live);
  return {
    pages: [...pages, ...history],
    pageParams: [null, ...cursorsAfter(pages), ...data.pageParams.slice(1)],
  };
}

/**
 * Applies the page limit to `pages` and `pageParams` together. A refresh or a live update keeps the
 * newest pages; a history read keeps the page it asked for and drops the newest edge instead, like
 * `maxPages` does for `fetchNextPage`.
 */
function limitPages(data: ChannelMessagesData, keep: 'newest' | 'oldest'): ChannelMessagesData {
  const excess = data.pages.length - CHANNEL_MESSAGES_MAX_PAGES;
  if (excess <= 0) return data;
  return keep === 'newest'
    ? {
        pages: data.pages.slice(0, CHANNEL_MESSAGES_MAX_PAGES),
        pageParams: data.pageParams.slice(0, CHANNEL_MESSAGES_MAX_PAGES),
      }
    : { pages: data.pages.slice(excess), pageParams: data.pageParams.slice(excess) };
}

function boundLivePage(
  data: ChannelMessagesData,
  keep: 'newest' | 'oldest' = 'newest',
): ChannelMessagesData {
  return limitPages(splitLivePage(data), keep);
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

/** Whether `messages` are all there from the first one to `next`. */
function followsWithoutGap(messages: readonly MessageResponse[], next: MessageResponse): boolean {
  const [oldest] = messages;
  return oldest !== undefined && BigInt(next.seq) - BigInt(oldest.seq) === BigInt(messages.length);
}

/**
 * Puts `message` on a page of its own after `page`, the only one, which keeps every row: a full page
 * would drop its oldest one. A refetch reads the older pages by their cursors, a server page each,
 * so a page that has grown over the limit is cut.
 */
function startNewPage(page: ChannelMessagesPage, message: MessageResponse): ChannelMessagesData {
  const offset = (page.offset ?? 0) + page.messages.length;
  const pages = [{ messages: [message], hasMore: true, offset }, ...cutPage(page)];
  return { pages, pageParams: [null, ...cursorsAfter(pages)] };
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
  const [fresh, ...history] = incoming.pages;
  if (!current || !fresh || isViewingHistory(current) || isViewingHistory(incoming)) {
    return incoming;
  }
  // A refresh of several pages can receive live events after the newest page has already loaded,
  // and those events may have split the live page more than once meanwhile: collect what is newer
  // than the response from every cached page, not only the first one.
  const freshNewest = fresh.messages.at(-1);
  const newer = current.pages
    .flatMap((page) => page.messages)
    .filter((message) => !freshNewest || BigInt(message.seq) > BigInt(freshNewest.seq));
  if (newer.length === 0) return incoming;

  const messages = resetFeed(newer, fresh.messages);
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

/**
 * Puts catch-up messages into the pages they belong to. A message the cache already holds, on
 * any page, is merged into that page: live events may have split the live page into history
 * pages while the request ran, so checking the live page alone would add a second copy. The
 * newer copy wins (`mergeMessages`, `isStaleCopy`). A message the cache does not hold goes to
 * the newest page whose oldest message is not newer than it, so page boundaries and cursors stay;
 * one older than the whole window is dropped (the window moved past it while the request ran).
 */
function mergeIntoPages(
  data: ChannelMessagesData,
  incoming: readonly MessageResponse[],
): ChannelMessagesData {
  const [live, ...history] = data.pages;
  if (!live || incoming.length === 0) return data;
  const pageById = new Map<string, number>();
  const pageByClientKey = new Map<string, number>();
  const clientKey = (message: MessageResponse) => `${message.authorId}\0${message.clientMsgId}`;
  data.pages.forEach((page, index) => {
    for (const message of page.messages) {
      pageById.set(message.id, index);
      pageByClientKey.set(clientKey(message), index);
    }
  });
  const newestCached = maxSeq(data.pages.flatMap((page) => page.messages));
  const homeOf = (message: MessageResponse) => {
    const known = pageById.get(message.id) ?? pageByClientKey.get(clientKey(message));
    if (known !== undefined) return known;
    const seq = BigInt(message.seq);
    const index = data.pages.findIndex((page, pageIndex) => {
      const oldest = page.messages[0];
      // An empty live page takes what is newer than every cached message.
      if (oldest === undefined) {
        return pageIndex === 0 && (newestCached === null || seq > BigInt(newestCached));
      }
      return BigInt(oldest.seq) <= seq;
    });
    // -1: older than the whole window. A late answer can be overtaken by live events that pushed
    // its rows out of the window; put on the live page they would sit above much newer history.
    return index;
  };
  const buckets = data.pages.map((): MessageResponse[] => []);
  for (const message of incoming) {
    const home = homeOf(message);
    if (home !== -1) buckets[home]?.push(message);
  }

  const keepBoundary = history.length > 0;
  const pages = data.pages.map((page, index) => {
    const added = buckets[index] ?? [];
    if (added.length === 0) return page;
    const merged = mergeMessages(page.messages, added);
    if (index > 0) return { ...page, messages: [...merged] };
    return {
      ...page,
      messages: keepBoundary ? [...merged] : merged.slice(-CHANNEL_MESSAGES_LIMIT),
      hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
    };
  });
  return boundLivePage({ ...data, pages });
}

/**
 * How a catch-up treats a first load that is still in flight (no cached page yet):
 * - `restart` (a reconnect, a seq gap): the load may have read the channel before the missed
 *   messages, so it is cancelled and sent again;
 * - `join` (a channel opened on a live connection): nothing was missed since the load started,
 *   so the in-flight load is joined, not repeated.
 */
export type FirstLoadPolicy = 'restart' | 'join';

function preserveHistoryWindow(queryClient: QueryClient, channelId: string): boolean {
  if (!getNewMessagesStore(queryClient, channelId).getState().isReadingHistory) return false;
  const queryKey = messagesQueryKey(channelId);
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  const page = data?.pages[0];
  const newest = page?.messages.at(-1);
  if (!data || !page || !newest) return false;
  if (isViewingHistory(data)) return true;

  // Give the open live page an upper boundary so a later refetch reads the same rows.
  const endOffset = (page.offset ?? 0) + page.messages.length;
  const cursor = {
    beforeSeq: (BigInt(newest.seq) + 1n).toString(),
    endOffset,
    limit: page.messages.length,
  };
  if (page.messages.length <= MESSAGES_PAGE_LIMIT) {
    queryClient.setQueryData<ChannelMessagesData>(queryKey, {
      ...data,
      pageParams: [cursor, ...data.pageParams.slice(1)],
    });
    return true;
  }

  // Live events that arrived while an older page loaded can grow the open page past what one
  // request may ask for. Split it into regular pages: a refetch reads the first one by this
  // cursor and every older one by `olderCursor`, with the default page size.
  const pages = cutPage(page);
  queryClient.setQueryData<ChannelMessagesData>(
    queryKey,
    limitPages(
      {
        pages: [...pages, ...data.pages.slice(1)],
        pageParams: [
          { ...cursor, limit: CHANNEL_MESSAGES_LIMIT },
          ...cursorsAfter(pages),
          ...data.pageParams.slice(1),
        ],
      },
      'oldest',
    ),
  );
  return true;
}

/** Resolves to whether the server was asked: with nothing to count from it is not. */
async function catchUpHistoryCount(
  queryClient: QueryClient,
  channelId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const store = getNewMessagesStore(queryClient, channelId);
  // From the end of what the live view holds without a gap: a message the catch-up found below a
  // newer live one (cache 1..20, live 22, missed 21) is still counted.
  const { seenThrough, historyCursor } = store.getState();
  if (seenThrough === undefined) return false;

  const stamp = getSessionStamp();
  const queryKey = messagesQueryKey(channelId);
  // A later recovery (the interval, a focus) resumes where the last one stopped.
  let afterSeq =
    historyCursor?.seenThrough === seenThrough ? historyCursor.afterSeq : seenThrough.toString();
  for (;;) {
    const page = await messagesList(
      channelId,
      { afterSeq, limit: String(CHANNEL_MESSAGES_LIMIT) },
      { signal },
    );
    if (
      signal?.aborted ||
      stamp !== getSessionStamp() ||
      store.getState().seenThrough !== seenThrough ||
      !isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))
    ) {
      return true;
    }

    store.getState().addHistoryMessages(page.messages);
    const nextSeq = maxSeq(page.messages);
    if (nextSeq === null || BigInt(nextSeq) <= BigInt(afterSeq)) return true;
    afterSeq = nextSeq;
    // Recoveries can overlap (an interval tick while a focus recovery waits): a late answer to
    // the earlier one must not move the cursor back over messages the other one already read.
    const readThrough = afterSeq;
    store.setState((state) => {
      const current = state.historyCursor;
      if (current?.seenThrough === seenThrough && BigInt(current.afterSeq) >= BigInt(readThrough)) {
        return state;
      }
      return { historyCursor: { seenThrough, afterSeq: readThrough } };
    });
    if (!page.hasMore) return true;
  }
}

/**
 * Brings the rows of a pinned or evicted history window up to date by `id` (UL-489). Its recovery
 * cannot be the query's own refetch: TanStack reads the pages one after another and derives each
 * cursor from the page before, so the window would move. Instead the seq range the window covers
 * is read from its newest end down, one regular page at a time, and every loaded row takes the
 * server's copy (`applyMessageChanges`): an edit or a delete whose live event was lost shows up,
 * while the rows, page boundaries and cursors stay. A message the window does not hold is not
 * added: a newer one is counted by `catchUpHistoryCount`. Tombstones come back on these reads, so
 * a delete is seen like an edit.
 */
async function refreshHistoryWindow(
  queryClient: QueryClient,
  channelId: string,
  signal?: AbortSignal,
): Promise<void> {
  const queryKey = messagesQueryKey(channelId);
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  if (!data || !isViewingHistory(data)) return;
  const rows = data.pages.flatMap((page) => page.messages);
  const newest = maxSeq(rows);
  if (newest === null) return;
  const oldest = rows.reduce(
    (min, message) => (BigInt(message.seq) < min ? BigInt(message.seq) : min),
    BigInt(newest),
  );

  let beforeSeq = (BigInt(newest) + 1n).toString();
  for (;;) {
    // The rows are loaded, so `version` guards their edits; their chips have no such guard.
    const followed = followMessageChanges(queryClient, channelId, { limit: READ_CHANGES_LIMIT });
    const since = reactionMoment();
    let page: MessagesList200;
    try {
      page = await messagesList(
        channelId,
        { beforeSeq, limit: String(CHANNEL_MESSAGES_LIMIT) },
        { signal },
      );
      // The reader may have returned to the latest page meanwhile: its rows are read on their own.
      if (signal?.aborted) return;
      const messages = followed.withHeard(page.messages, since);
      queryClient.setQueryData<ChannelMessagesData>(queryKey, (current) =>
        current && isViewingHistory(current)
          ? applyMessageChanges(current, messages, true)
          : current,
      );
    } finally {
      followed.stop();
    }
    if (!isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) return;
    readUnderWay(queryClient, queryKey)?.noteReread(page.messages, since);
    const first = page.messages[0];
    if (!page.hasMore || !first || BigInt(first.seq) <= oldest) return;
    beforeSeq = first.seq;
  }
}

/**
 * Brings one channel's cached feed up to date after a reconnect or a seq gap (STACK §4.4).
 * The request is seq-based so a hole older than the newest page can still be filled. Messages go
 * into the cached pages through `mergeIntoPages`: a copy that arrived meanwhile, on any page, is
 * the same row, not a duplicate. After a large gap, a reader at the end reloads the latest page.
 * A reader who scrolled up keeps the open rows and sees the missed messages counted in the pill.
 *
 * After a connect the cached feed is in doubt (UL-1120). The read of its query that ends this
 * confirms it. Where there is none (the requests before it failed, or a page of history is open),
 * the whole feed is read when a doubt is left: should that fail too, the page hides the feed.
 */
export async function catchUpChannelMessages(
  queryClient: QueryClient,
  channelId: string,
  firstLoad: FirstLoadPolicy = 'restart',
): Promise<void> {
  const read = beginPartialRead(queryClient, messagesQueryKey(channelId));
  try {
    await catchUpFeed(queryClient, channelId, firstLoad, read.extend, async () => {
      const isAsked = await catchUpHistoryCount(queryClient, channelId);
      if (read.isInDoubt() && !(isAsked && read.confirm())) await read.readWhole();
    });
  } catch (error) {
    if (!read.isInDoubt()) throw error;
    await read.readWhole();
  }
}

async function catchUpFeed(
  queryClient: QueryClient,
  channelId: string,
  firstLoad: FirstLoadPolicy,
  onAnswered: () => void,
  catchUpHistory: () => Promise<void>,
): Promise<void> {
  const queryKey = messagesQueryKey(channelId);
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  if (!data) {
    if (firstLoad === 'join') {
      await queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
      return;
    }
    // An invalidation would join the in-flight first load, which may have read the channel
    // before the missed messages: cancel it so the read starts now.
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey });
    return;
  }
  if (isViewingHistory(data)) {
    await catchUpHistory();
    return;
  }
  const confirmed = data.pages.toReversed().flatMap((page) => page.messages);
  // A message it brings can be edited or deleted before the last page is there.
  const stamp = getSessionStamp();
  const followed = followMessageChanges(queryClient, channelId, { limit: READ_CHANGES_LIMIT });
  const since = reactionMoment();
  let result: Awaited<ReturnType<typeof catchUp>>;
  try {
    const { kind, messages } = await catchUp(confirmed, (query) => messagesList(channelId, query));
    // Nothing is waited for from here to the write below, so nothing can come between.
    const rows = followed.withHeard([...messages], since);
    result = { kind, messages: withNewerCopies(rows, [], followed.changes()) };
  } finally {
    followed.stop();
  }
  // It was read as somebody else: the feed is the next person's by now.
  if (stamp !== getSessionStamp()) return;
  onAnswered();
  // The reader may have scrolled into history while the request ran.
  if (isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) {
    await catchUpHistory();
    return;
  }
  if (followed.isCut()) {
    // What it brings can be older than an edit or a delete that is forgotten by now.
    await queryClient.invalidateQueries({ queryKey });
    return;
  }

  if (result.kind === 'reset') {
    if (preserveHistoryWindow(queryClient, channelId)) {
      await catchUpHistory();
      return;
    }

    await queryClient.resetQueries({ queryKey, exact: true });
    return;
  }

  if (result.messages.length > 0) {
    const current = queryClient.getQueryData<ChannelMessagesData>(queryKey);
    if (current) {
      const merged = mergeIntoPages(current, result.messages);
      const firstKnown = current.pages.at(-1)?.messages[0];
      const firstMerged = merged.pages.at(-1)?.messages[0];
      if (
        firstKnown &&
        firstMerged &&
        BigInt(firstMerged.seq) > BigInt(firstKnown.seq) &&
        preserveHistoryWindow(queryClient, channelId)
      ) {
        await catchUpHistory();
        return;
      }
      queryClient.setQueryData<ChannelMessagesData>(queryKey, merged);
    }
  }

  await queryClient.invalidateQueries({ queryKey });
}

/**
 * Leaves the history window for the latest page. The latest page shows every counted message, so
 * the new messages count is cleared too, whatever returned the feed (the pill, an own send).
 */
export function returnToLatestMessages(queryClient: QueryClient, channelId: string): void {
  const store = getNewMessagesStore(queryClient, channelId);
  store.setState({ returnsOnceFree: false });
  store.getState().clear();
  void queryClient.resetQueries({ queryKey: messagesQueryKey(channelId), exact: true });
}

/** The same for an own message, which waits until the reader lets go of the feed (UL-852). */
function returnToOwnMessage(queryClient: QueryClient, channelId: string): void {
  const store = getNewMessagesStore(queryClient, channelId);
  if (store.getState().isHeld) store.setState({ returnsOnceFree: true });
  else returnToLatestMessages(queryClient, channelId);
}

/** Drops any older in-flight read, then refetches the newest page. */
export function refetchMessages(queryClient: QueryClient, channelId: string): void {
  const queryKey = messagesQueryKey(channelId);
  if (isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) return;
  // Before the first page arrives an invalidation would join that in-flight request, which may
  // have read the channel before the change committed: cancel it so the refetch starts now.
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

/** Runs this channel's catch-up through the transport's `syncing` bookkeeping (a seq gap). */
function syncChannelCatchUp(queryClient: QueryClient, channelId: string): void {
  void syncWith(() => catchUpChannelMessages(queryClient, channelId, 'restart'));
}

/** Whether the cache contains the exact canonical message (id, authorId and clientMsgId). */
function isExactMessageInCache(
  queryClient: QueryClient,
  queryKey: ReturnType<typeof messagesQueryKey>,
  message: MessageResponse,
): boolean {
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  if (!data) return false;
  const key = keyOf(message.clientMsgId);
  return data.pages.some((page) =>
    page.messages.some(
      (item) =>
        item.id === message.id &&
        item.authorId === message.authorId &&
        keyOf(item.clientMsgId) === key,
    ),
  );
}

/**
 * Puts one confirmed message (a live `message:new` or the sender's own 201) into the newest-page
 * cache. A seq above a gap means something before it never reached this client (an event lost on
 * a live connection, or posted while the socket was down): the message is still shown, and the
 * page is refetched so the hole does not stay until a reload. Without a cached page there is
 * nothing to patch, so the page is read. A confirmation under a key this client is still sending
 * also settles that outgoing row, so a lost POST answer never leaves a ghost "sending" row.
 *
 * Returns `true` when the exact canonical message is reachable in the committed cache. An own
 * send that got dropped from a full single newest page returns `false` and resets the feed so the
 * canonical copy can be loaded and confirmed safely.
 */
function applyMessage(
  queryClient: QueryClient,
  channelId: string,
  message: MessageResponse,
  currentUserId: string | undefined,
): boolean {
  // An own send confirmed by the broadcast (its POST answer was lost) must not vanish: the row
  // leaves the backup store only together with the canonical copy becoming reachable.
  // The key alone is not enough: another author could reuse the same clientMsgId, so an own send
  // is determined by the author id (UL-193).
  const ownSend =
    message.authorId === currentUserId && hasPendingChannelSend(channelId, message.clientMsgId);
  const queryKey = messagesQueryKey(channelId);
  const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  // Once the live page has been evicted, the latest messages belong outside this window. Someone
  // else's message never moves the reader; the reader's own confirmed send returns the feed to
  // the latest page, exactly like its POST answer would have.
  if (isViewingHistory(data)) {
    if (ownSend) returnToOwnMessage(queryClient, channelId);
    return false;
  }
  const page = data?.pages[0];
  if (!page) {
    refetchMessages(queryClient, channelId);
    return false;
  }
  const oldest = page.messages[0];
  const state = queryClient.getQueryState(queryKey);
  const loadingHistory =
    state?.fetchStatus !== 'idle' && state?.fetchMeta?.fetchMore?.direction === 'forward';
  const gap = isSeqGap(page.messages, message, page.messages.length === 0 ? '0' : null);
  const keepBoundary = loadingHistory || data.pages.length > 1;
  const belowBoundary = keepBoundary && oldest && BigInt(message.seq) < BigInt(oldest.seq);

  if (!belowBoundary) {
    const isHeld =
      !keepBoundary &&
      page.messages.length >= CHANNEL_MESSAGES_LIMIT &&
      getNewMessagesStore(queryClient, channelId).getState().isHeld;
    // With a message missing a refetch would put it on the older page, and drop a row for it. The
    // page grows then, and the catch-up keeps it as history.
    const startsPage = isHeld && followsWithoutGap(page.messages, message);
    const updated = startsPage
      ? startNewPage(page, message)
      : {
          ...data,
          // An own confirmation is never trimmed off a full newest page (its ACK may arrive after
          // fifty newer messages): the row leaves only once its canonical copy is reachable.
          pages: [
            insertMessage(page, message, keepBoundary || ownSend || isHeld),
            ...data.pages.slice(1),
          ],
        };
    const foreign = message.authorId !== currentUserId || message.pullRequest !== undefined;
    if (!loadingHistory && foreign) {
      const { isReadingHistory, addHistoryMessages } = getNewMessagesStore(
        queryClient,
        channelId,
      ).getState();
      if (isReadingHistory) {
        const firstKnown = data.pages.at(-1)?.messages[0];
        const firstUpdated = boundLivePage(updated).pages.at(-1)?.messages[0];
        if (
          firstKnown &&
          firstUpdated &&
          BigInt(firstUpdated.seq) > BigInt(firstKnown.seq) &&
          preserveHistoryWindow(queryClient, channelId)
        ) {
          addHistoryMessages([message]);
          if (gap) syncChannelCatchUp(queryClient, channelId);
          return false;
        }
      }
    }

    queryClient.setQueryData<ChannelMessagesData>(queryKey, updated);
    if (startsPage && state?.fetchStatus !== 'idle') {
      // The refresh under way knows of one page only, and would take the other away.
      void queryClient
        .cancelQueries({ queryKey }, { revert: false })
        .then(() => queryClient.invalidateQueries({ queryKey }));
    }
    const committed = isExactMessageInCache(queryClient, queryKey, message);
    if (committed && message.authorId === currentUserId) {
      confirmFromFeed(channelId, message);
    } else if (ownSend) {
      // The own confirmed message fell outside the loaded window: bring the reader back to the
      // newest page so the canonical copy becomes visible before the outgoing reserve is removed.
      returnToOwnMessage(queryClient, channelId);
    }
    if (gap) syncChannelCatchUp(queryClient, channelId);
    return committed;
  }

  if (ownSend) {
    // The own confirmed message fell outside the loaded window: bring the reader back to the
    // newest page so the canonical copy becomes visible before the outgoing reserve is removed.
    returnToOwnMessage(queryClient, channelId);
  }
  if (gap) syncChannelCatchUp(queryClient, channelId);
  return false;
}

/**
 * Patches the open channel's newest-page cache from one wire payload (`applyMessage`). Invalid
 * payloads and other channels are ignored.
 */
export function applyMessageNewEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
  currentUserId: string | undefined,
): void {
  const parsed = MessageNewEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('message:new: ignored an invalid payload', parsed.error);
    return;
  }
  const { message } = parsed.data;
  if (message.channelId !== channelId) return;
  if (
    isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(messagesQueryKey(channelId)))
  ) {
    const store = getNewMessagesStore(queryClient, channelId);
    const { addHistoryMessages } = store.getState();
    if (isUnseenMessage(store.getState(), message)) {
      // A pull request message is signed by a stand-in (UL-332): it is nobody's own send.
      if (message.authorId === currentUserId && message.pullRequest === undefined) {
        returnToOwnMessage(queryClient, channelId);
        return;
      }
      addHistoryMessages([message]);
    }
  }
  applyMessage(queryClient, channelId, message, currentUserId);
}

/**
 * One subscription for the open channel. It adds the message listener and registers this
 * channel's catch-up: the connection transport runs it on every `connect` and keeps the tab in
 * `syncing` until it settles. A first load in flight at that moment is read again (`restart`).
 * When the socket is already connected (a remount, a channel switch), events of the channel
 * were not delivered while it was closed, so the catch-up runs at once, but quietly
 * (`runCatchUp`): opening a channel is not a reconnect and must not show the syncing banner. It
 * joins a first load in flight. While the socket is down, opening the channel still reads the
 * newest page again. Unmounting removes only this channel's listener and catch-up registration;
 * the session socket stays open.
 */
export function subscribeToChannelMessages(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off' | 'connected'>,
  currentUserId: string | undefined,
): () => void {
  const onMessage = (payload: unknown) => {
    applyMessageNewEvent(queryClient, channelId, payload, currentUserId);
  };
  const onMessageUpdated = (payload: unknown) => {
    applyMessageUpdatedEvent(queryClient, channelId, payload);
  };
  const onMessageDeleted = (payload: unknown) => {
    applyMessageDeletedEvent(queryClient, channelId, payload);
  };
  const onFileReady = (payload: unknown) => {
    applyFileReadyEvent(queryClient, channelId, payload);
  };
  const onTaskCreated = (payload: unknown) => {
    void applyTaskCreatedEvent(queryClient, channelId, payload);
  };
  const onTaskUpdated = (payload: unknown) => {
    applyTaskUpdatedEvent(queryClient, channelId, payload);
  };
  const unregisterCatchUp = registerCatchUp(async () => {
    // Once all catch-ups of this connect have begun: one of them puts the cached feed in doubt.
    await Promise.resolve();
    await catchUpChannelMessages(queryClient, channelId, 'restart');
  });

  socket.on(MESSAGE_NEW_EVENT, onMessage);
  socket.on(MESSAGE_UPDATED_EVENT, onMessageUpdated);
  socket.on(MESSAGE_DELETED_EVENT, onMessageDeleted);
  socket.on(FILE_READY_EVENT, onFileReady);
  socket.on(TASK_CREATED_EVENT, onTaskCreated);
  socket.on(TASK_UPDATED_EVENT, onTaskUpdated);

  const queryKey = messagesQueryKey(channelId);
  if (isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) {
    returnToLatestMessages(queryClient, channelId);
  } else if (socket.connected) {
    void runCatchUp(async () => {
      try {
        await catchUpChannelMessages(queryClient, channelId, 'join');
      } catch (error) {
        // The newest page is still to be read: the decision where to open waits for it (UL-808).
        if (!isViewingHistory(queryClient.getQueryData<ChannelMessagesData>(queryKey))) {
          void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
        }
        throw error;
      }
    });
  } else {
    void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
  }

  return () => {
    unregisterCatchUp();
    socket.off(MESSAGE_NEW_EVENT, onMessage);
    socket.off(MESSAGE_UPDATED_EVENT, onMessageUpdated);
    socket.off(MESSAGE_DELETED_EVENT, onMessageDeleted);
    socket.off(FILE_READY_EVENT, onFileReady);
    socket.off(TASK_CREATED_EVENT, onTaskCreated);
    socket.off(TASK_UPDATED_EVENT, onTaskUpdated);
  };
}

export function useLiveChannelMessages(channelId: string, currentUserId: string | undefined): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToChannelMessages(channelId, queryClient, getSocket(), currentUserId),
    [channelId, queryClient, currentUserId],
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

export function useChannelMessages(channelId: string, currentUserId: string | undefined) {
  const queryClient = useQueryClient();
  const queryKey = messagesQueryKey(channelId);
  const windowReadRef = useRef<AbortSignal>(null);
  /**
   * A read confirms the feed after a reconnect (UL-1120), but a pinned window does not take its
   * answer: it keeps its rows, and those that the answer does not hold would come back unread. So
   * every row of the window is read by its number too, once in a read: until the read has ended the
   * window stays the same one (`structuralSharing`).
   */
  const confirmWindow = async (signal: AbortSignal) => {
    const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
    const isOlder = queryClient.getQueryState(queryKey)?.fetchMeta?.fetchMore !== undefined;
    if (isOlder || !data || !isViewingHistory(data)) return;
    if (!beginPartialRead(queryClient, queryKey).isInDoubt()) return;
    if (windowReadRef.current === signal) return;
    await refreshHistoryWindow(queryClient, channelId, signal);
    windowReadRef.current = signal;
  };
  const feed = useInfiniteQuery({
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
      // A read has no regard to what was edited, deleted, reacted to or made a task since it began: the
      // message can be in the cache, or on a page that this read is the first to bring.
      const read = readUnderWay(queryClient, queryKey);
      const result = next as ChannelMessagesData;
      const incoming = withNewerPages(
        current,
        read?.withHeard(result, current) ?? result,
        read?.changes() ?? [],
      );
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
        // The limit applies after the live page is split, so the page just read is never dropped.
        const merged = {
          pages: [...current.pages, oldest],
          pageParams: [...current.pageParams, cursor],
        };
        return replaceEqualDeep(current, boundLivePage(merged, 'oldest'));
      }
      // A live refetch must not replace a window that was pinned meanwhile. An older page is
      // appended above (the window may have been pinned while that page was loading).
      if (current && isViewingHistory(current) && !isViewingHistory(incoming)) {
        return current;
      }
      // A refetch of a pinned or evicted window (an edit conflict, say) reads its pages again by
      // cursors TanStack derives from each page before. A gap in the numbering the window skipped
      // (live `52` came before `51`) moves those reads: `3..52` would replace `2..50, 52`. The
      // window keeps its rows and cursors and only takes the server's copy of each (UL-489); a
      // message it does not hold is counted, not added (`catchUpHistoryCount`).
      if (
        current &&
        isViewingHistory(current) &&
        isViewingHistory(incoming) &&
        !fetchingOlder &&
        state?.fetchStatus === 'fetching'
      ) {
        const fresh = incoming.pages.flatMap((page) => page.messages);
        return replaceEqualDeep(current, applyMessageChanges(current, fresh, true));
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
      const read = followRead(queryClient, queryKey, signal, channelId);
      if (pageParam !== null) {
        const answer = await messagesList(
          channelId,
          {
            beforeSeq: pageParam.beforeSeq,
            limit: String(pageParam.limit ?? CHANNEL_MESSAGES_LIMIT),
          },
          { signal },
        );
        await confirmWindow(signal);
        return read.take({ ...answer, offset: pageParam.endOffset - answer.messages.length });
      }

      const page = read.take(await messagesList(channelId, historyParams, { signal }));
      const current = queryClient.getQueryData<ChannelMessagesData>(queryKey);
      const currentPage = current?.pages[0];
      const merged = mergeRefetchedPage(currentPage, page, (current?.pages.length ?? 0) > 1);
      const firstKnown = currentPage?.messages[0];
      const firstMerged = merged.messages[0];
      if (
        !signal.aborted &&
        currentPage &&
        firstKnown &&
        firstMerged &&
        BigInt(firstMerged.seq) > BigInt(firstKnown.seq) &&
        preserveHistoryWindow(queryClient, channelId)
      ) {
        await catchUpHistoryCount(queryClient, channelId, signal);
        await confirmWindow(signal);
        return currentPage;
      }
      await confirmWindow(signal);
      return read.take(merged);
    },
  });

  // Confirm own pending sends only after TanStack Query has committed the canonical message to
  // the cache. Structural sharing runs before the success dispatch, so the confirmation happens
  // here in a post-commit effect instead (UL-193). Live events and history pages must match the
  // current user by authorId; a direct POST ACK is handled separately by useSendMessage so it does
  // not depend on author-check, but also does not treat a foreign message with the same clientMsgId
  // as the user's own.
  useEffect(() => {
    const messages = feed.data?.messages;
    if (!messages || !currentUserId) return;
    for (const message of messages) {
      if (message.authorId === currentUserId) {
        confirmFromFeed(channelId, message);
      }
    }
  }, [channelId, currentUserId, feed.data]);

  // A pinned or evicted window turns the query's own recovery off (a refetch would read its pages
  // by moving cursors), so the same interval and focus recovery count missed messages and bring
  // the open rows up to date by id instead.
  const viewingHistory = feed.data?.isViewingHistory ?? false;
  useEffect(() => {
    if (!viewingHistory) return;
    const controller = new AbortController();
    const recover = () => {
      // Only the messages newer than the live view had: it changes no row, so it can run beside any
      // read of the rows.
      catchUpHistoryCount(queryClient, channelId, controller.signal).catch(() => undefined);
      // Hidden after a reconnect (UL-1120): only a full read brings the page back. It reads the rows
      // by number too, and a second such read, answered after it, could bring older counts of
      // reactions and replies (UL-1128).
      const read = beginPartialRead(queryClient, messagesQueryKey(channelId));
      if (read.isInDoubt()) {
        void read.readWhole();
        return;
      }
      // Edits and deletes of the open rows whose live events were lost (UL-489).
      refreshHistoryWindow(queryClient, channelId, controller.signal).catch(() => undefined);
    };
    const interval = setInterval(() => {
      if (focusManager.isFocused()) recover();
    }, FEED_RECOVERY_INTERVAL_MS);
    const unsubscribe = focusManager.subscribe((focused) => {
      if (focused) recover();
    });
    return () => {
      controller.abort();
      clearInterval(interval);
      unsubscribe();
    };
  }, [channelId, queryClient, viewingHistory]);

  return feed;
}

/**
 * Sends one message. An optimistic pending row is backed up in the composer store (the composer
 * adds it in the submit handler, `onMutate` again for any other caller), the canonical 201, a live
 * `message:new` or a refetched page confirms it, and an error turns it into a failed row with
 * Retry where retrying can help. When the outcome is unknown (timeout, lost connection, 5xx) the
 * newest page is read first, so a message the server did store is confirmed instead of failed.
 * `clientMsgId` is created once per logical message and reused on Retry (the API deduplicates it).
 * No automatic retries: the user chooses when to retry. The channel comes from each request's
 * variables, so a send stays with the channel it was submitted to even after a channel switch.
 */
export function useSendMessage() {
  const t = useTranslations('chat.schedule');
  const queryClient = useQueryClient();
  const me = useAuthMe();
  return useMessagesCreate({
    mutation: {
      retry: false,
      // The send must own its offline behavior: with the default networkMode React Query
      // pauses the mutation while its onlineManager is offline (a real browser fires the
      // `offline` event, e.g. on DevTools offline), so `mutationFn` would never run and the
      // paused send would deliver behind the user's back after reconnect. `always` runs
      // `mutationFn` at once: it fails fast below when offline.
      networkMode: 'always',
      mutationFn: async (variables) => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          // Nothing left the client: the row can be deleted safely.
          throw new OfflineError();
        }
        const controller = new AbortController();
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const sendPromise = messagesCreate(variables.channelId, variables.data, {
          signal: controller.signal,
        });
        // The abandoned fetch may settle late; swallow it so it is not an unhandled rejection.
        sendPromise.catch(() => undefined);
        try {
          return await Promise.race([
            sendPromise,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                controller.abort();
                const timeoutError = new Error('Send timed out');
                timeoutError.name = 'TimeoutError';
                reject(timeoutError);
              }, SEND_TIMEOUT_MS);
            }),
          ]);
        } catch (error) {
          if (!classifySendError(error).outcomeUnknown) throw error;
          const stored = await findStoredSend(
            variables.channelId,
            variables.data.clientMsgId,
            me.data?.id,
          );
          if (stored) return stored;
          throw error;
        } finally {
          clearTimeout(timeoutId);
        }
      },
      onMutate: (variables) => {
        addPendingChannelSend(variables.channelId, {
          clientMsgId: variables.data.clientMsgId,
          body: variables.data.body ?? '',
          ...(variables.data.attachmentIds === undefined
            ? {}
            : { attachmentIds: variables.data.attachmentIds }),
          createdAt: Date.now(),
          status: 'pending',
        });
        // A send submitted while reading history belongs to the newest end: return the feed to
        // the latest page right away, so the optimistic row — and a failure with its Retry, if
        // the send never lands — is visible instead of hanging outside the old window.
        if (
          isViewingHistory(
            queryClient.getQueryData<ChannelMessagesData>(messagesQueryKey(variables.channelId)),
          )
        ) {
          returnToOwnMessage(queryClient, variables.channelId);
        }
        return getSessionStamp();
      },
      onSuccess: (message, variables, stamp) => {
        if (stamp !== getSessionStamp()) return;
        const queryKey = messagesQueryKey(variables.channelId);
        const data = queryClient.getQueryData<ChannelMessagesData>(queryKey);
        // A POST ACK is always the current user's own message, so authorId is a reliable fallback
        // when the auth query has not resolved yet (tests render SendProbe without waiting for me).
        const currentUserId = me.data?.id ?? message.authorId;
        let committed = false;
        if (isViewingHistory(data)) {
          returnToOwnMessage(queryClient, variables.channelId);
        } else {
          committed = applyMessage(queryClient, variables.channelId, message, currentUserId);
        }
        // The outgoing row is removed only once the exact canonical copy is visible in the
        // committed query cache: either applyMessage inserted it, or the reset/refetch above will
        // bring it and the post-commit effect in useChannelMessages will confirm it (UL-193).
        // The key alone is not enough: another author could reuse the same clientMsgId.
        const hasCanonical = committed || isExactMessageInCache(queryClient, queryKey, message);
        noteSendAnswered(variables.channelId, message.clientMsgId);
        if (hasCanonical) {
          confirmPendingChannelSend(variables.channelId, message.clientMsgId);
        }
      },
      onError: (error, variables, stamp) => {
        // The session that ended took the row off the page. Its author gets the stored copy back as
        // a failed send (`restorePendingSends`).
        if (stamp !== getSessionStamp()) return;
        const failure = classifySendError(error);
        const { clientMsgId } = variables.data;
        const isBack =
          failure.code === 'message.client_msg_id_reused'
            ? giveBackUnsent(variables.channelId, clientMsgId, failure)
            : null;
        if (isBack === null) failPendingChannelSend(variables.channelId, clientMsgId, failure);
        else {
          toast({
            palette: 'warning',
            title: t('replacedTitle'),
            description: t(isBack ? 'replacedText' : 'replacedKept'),
          });
        }
        // A 403 says the channel changed under the page — it was archived or the write right
        // went away (UL-465). Reread its detail so the composer and controls follow the fresh
        // state, even when the `channel:updated` event never arrived.
        if (failure.code === 'message.send_forbidden') {
          void invalidateChannelDetail(queryClient, variables.channelId);
        }
      },
    },
  });
}

/**
 * Drops one failed row from the backup store when the user dismisses it. A send whose outcome is
 * unknown may have been stored after all, so the newest page is read again: such a message then
 * shows up as an ordinary sent message instead of reappearing unexpectedly later.
 */
export function removeOutgoingMessage(
  queryClient: QueryClient,
  channelId: string,
  clientMsgId: string,
): void {
  const row = getPendingChannelSend(channelId, clientMsgId);
  removePendingChannelSend(channelId, clientMsgId);
  if (row?.status !== 'failed' || row.failure.outcomeUnknown) {
    refetchMessages(queryClient, channelId);
  }
}

/** What the editing session learns from a save, wherever the editor is mounted at the time. */
export interface EditMessageCallbacks {
  onSaved?: (message: MessageResponse, variables: MessagesUpdateMutationVariables) => void;
  onError?: (error: unknown, variables: MessagesUpdateMutationVariables) => void;
}

/**
 * Puts a root's thread summary from a `thread:reply:new` event (UL-245) on its cached copy in the
 * feed, whichever page holds it, so the thread line under it counts the reply without a refetch.
 * Summaries of concurrent replies can arrive out of order and `replyCount` never goes down, so a
 * cached summary with a greater count is kept. A root that is not loaded is left alone: it comes
 * with its summary when its page is read.
 */
export function applyThreadSummary(
  queryClient: QueryClient,
  channelId: string,
  rootId: string,
  thread: ThreadSummary,
): void {
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (data) => {
    if (!data) return data;
    const pages = data.pages.map((page) => {
      const cached = page.messages.find((item) => item.id === rootId);
      if (cached === undefined) return page;
      if (cached.thread !== undefined && cached.thread.replyCount > thread.replyCount) return page;
      return {
        ...page,
        messages: page.messages.map((item) => (item.id === rootId ? { ...item, thread } : item)),
      };
    });
    return pages.some((page, index) => page !== data.pages[index]) ? { ...data, pages } : data;
  });
}

/**
 * Replaces cached messages with the server's copies of them, in whichever page holds each one. A
 * cached copy that is newer (a tombstone, or a higher version) is kept: see `isStaleCopy`. A message
 * that is not loaded is not added, so the pages, their cursors and `hasMore` stay as they are; with
 * nothing to replace, the data is returned unchanged. `fromHistory` marks copies from a history
 * read, which carry the full chips (see `keepReadOnlyFields`). Exported for its tests.
 */
export function applyMessageChanges(
  data: ChannelMessagesData,
  messages: readonly MessageResponse[],
  fromHistory = false,
): ChannelMessagesData {
  if (messages.length === 0) return data;
  const fresh = new Map(messages.map((message) => [message.id, message]));
  const pages = data.pages.map((page) => {
    const rows = page.messages.map((item) => {
      const message = fresh.get(item.id);
      if (message === undefined || message === item || isStaleCopy(item, message)) return item;
      // `tasks`, `thread` and `reactions` ride only on history reads (UL-284, UL-242, UL-246): a
      // mutation answer never carries them, so a wholesale replacement would drop the plaques, the
      // thread line and the chips on every edit or delete. The cached ones survive the replacement;
      // stale ones are re-read with the next history page anyway.
      return keepReadOnlyFields(item, message, fromHistory);
    });
    return rows.some((row, index) => row !== page.messages[index])
      ? { ...page, messages: rows }
      : page;
  });
  return pages.some((page, index) => page !== data.pages[index]) ? { ...data, pages } : data;
}

function applyMessageChange(
  data: ChannelMessagesData,
  message: MessageResponse,
): ChannelMessagesData {
  return applyMessageChanges(data, [message]);
}

/**
 * Replaces one cached message with the server's copy of it, in whichever page holds it. A cached
 * read still in flight started before the mutation and would bring stale data back, so it is
 * cancelled; the first read is not, since nothing would ask for the feed again (`followRead` puts
 * its copy right). Its rollback keeps live messages added meanwhile: query-core moves the revert point
 * along with every `setQueryData` made during the fetch. Does nothing and returns false once the
 * session the change was sent in (`stamp`) has ended.
 */
async function replaceMessageInCache(
  queryClient: QueryClient,
  channelId: string,
  message: MessageResponse,
  stamp: string,
): Promise<boolean> {
  if (stamp !== getSessionStamp()) return false;
  const queryKey = messagesQueryKey(channelId);
  if (queryClient.getQueryData(queryKey) !== undefined) {
    await queryClient.cancelQueries({ queryKey });
    if (stamp !== getSessionStamp()) return false;
  }
  queryClient.setQueryData<ChannelMessagesData>(queryKey, (current) =>
    current ? applyMessageChange(current, message) : current,
  );
  patchUnreadWindows(queryClient, channelId, message, isStaleCopy);
  return true;
}

/**
 * Applies one live `message:updated` or mutation response to the cached feed. Invalid payloads
 * and other channels are ignored.
 */
export function applyMessageUpdatedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = MessageUpdatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('message:updated: ignored an invalid payload', parsed.error);
    return;
  }
  const { message } = parsed.data;
  if (message.channelId !== channelId) return;
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (current) =>
    current ? applyMessageChange(current, message) : current,
  );
  patchUnreadWindows(queryClient, channelId, message, isStaleCopy);
}

/**
 * Applies one live `file:ready` (UL-268): the worker settled an image. The attachment of the
 * cached row turns READY with its size (its box takes the real proportions and the image asks for
 * its links, `POST /files/sign`) or REJECTED, in place. The result is also recorded by file id
 * (`markFileSettled`): the event may come before `message:new` brings the row. Invalid payloads
 * and other channels are ignored; an attachment no longer PENDING is left as it is.
 */
export function applyFileReadyEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = FileReadyEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('file:ready: ignored an invalid payload', parsed.error);
    return;
  }
  const event = parsed.data;
  if (event.channelId !== channelId) return;
  const settled =
    event.status === 'READY'
      ? { status: 'READY' as const, width: event.width, height: event.height }
      : { status: 'REJECTED' as const };
  markFileSettled(queryClient, event.fileId, settled);
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (current) => {
    if (!current) return current;
    const pages = current.pages.map((page) => {
      const messages = page.messages.map((message) => {
        if (message.id !== event.messageId || !message.attachments) return message;
        const attachments = message.attachments.map((attachment) =>
          attachment.fileId === event.fileId && attachment.status === 'PENDING'
            ? { ...attachment, ...settled }
            : attachment,
        );
        return attachments.some((attachment, index) => attachment !== message.attachments?.[index])
          ? { ...message, attachments }
          : message;
      });
      return messages.some((message, index) => message !== page.messages[index])
        ? { ...page, messages }
        : page;
    });
    return pages.some((page, index) => page !== current.pages[index])
      ? { ...current, pages }
      : current;
  });
}

/**
 * Attaches the plaque of a task just created from a message to the cached feed row, in place
 * (UL-284): the creator sees the plaque at once, without invalidating the feed and losing the
 * reading position. A row outside the loaded pages comes with the plaque: a page on its way takes
 * it as it lands (`noteMessageTask`), and a later read brings it. A key already present (a double
 * answer, a repeated dialog submit) is not duplicated. A cached read still in flight started before
 * the task existed and would land without it, overwriting the plaque with an equal-version copy, so
 * it is cancelled first — the same guard as `replaceMessageInCache`. Reads started afterwards bring
 * the plaque from the server itself. The thread under the message has its own copy of it: it is
 * told in the same way.
 */
export async function appendTaskToMessage(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  task: MessageTask,
): Promise<void> {
  noteMessageTask(queryClient, channelId, { messageId, task });
  const queryKey = messagesQueryKey(channelId);
  // The cancel guard applies only when the row is actually loaded: with the row absent nothing
  // is written anyway, and killing the inflight first read would leave the feed on a spinner
  // until the next refocus or interval refetch.
  const loaded = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  const rowPresent =
    loaded?.pages.some((page) => page.messages.some((message) => message.id === messageId)) ??
    false;
  if (rowPresent) {
    const stamp = getSessionStamp();
    await queryClient.cancelQueries({ queryKey });
    if (stamp !== getSessionStamp()) return;
  }
  queryClient.setQueryData<ChannelMessagesData>(queryKey, (current) => {
    if (!current) return current;
    const pages = current.pages.map((page) => {
      if (!page.messages.some((message) => message.id === messageId)) return page;
      const messages = page.messages.map((message) =>
        message.id === messageId ? withTask(message, task) : message,
      );
      // A duplicate plaque (a double answer, a repeated dialog submit) keeps the row as it is.
      return messages.every((row, index) => row === page.messages[index])
        ? page
        : { ...page, messages };
    });
    return pages.some((page, index) => page !== current.pages[index])
      ? { ...current, pages }
      : current;
  });
}

/**
 * The newest plaque seen per task in live task events (UL-285), per query client, keyed by
 * `workspaceSlug/taskKey`. Events of one task may arrive out of order (two requests answered by
 * two replicas); the task's `version` says which one is newer, so an older event never overwrites
 * a newer plaque, and a `task:created` that arrives after an update of the same task shows the
 * updated plaque.
 */
const latestTaskPlaques = new WeakMap<
  QueryClient,
  Map<string, { version: number; task: MessageTask }>
>();

/**
 * Records a plaque seen in a task event. `fresh` is false when the event is not newer than one
 * already seen (a stale or repeated event); `task` is the newest plaque known for the task.
 */
function recordTaskPlaque(
  queryClient: QueryClient,
  workspaceSlug: string,
  task: MessageTask,
  version: number,
): { fresh: boolean; task: MessageTask } {
  let plaques = latestTaskPlaques.get(queryClient);
  if (!plaques) {
    plaques = new Map();
    latestTaskPlaques.set(queryClient, plaques);
  }
  const id = `${workspaceSlug}/${task.key}`;
  const known = plaques.get(id);
  if (known && known.version >= version) return { fresh: false, task: known.task };
  plaques.set(id, { version, task });
  return { fresh: true, task };
}

function samePlaque(a: MessageTask, b: MessageTask): boolean {
  return (
    a.key === b.key && a.projectKey === b.projectKey && a.title === b.title && a.status === b.status
  );
}

/**
 * `task:created` (UL-285): a task was created from a message of this channel; the message gets
 * its plaque at once, as it does for the author from the create answer. If an update of the same
 * task already arrived, the plaque shows the updated values. Invalid payloads and other channels
 * are ignored.
 */
export function applyTaskCreatedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): Promise<void> {
  const parsed = TaskCreatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:created: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId: eventChannelId, messageId, task, version } = parsed.data;
  if (eventChannelId.toLowerCase() !== channelId.toLowerCase()) return Promise.resolve();
  const newest = recordTaskPlaque(queryClient, workspaceSlug, task, version).task;
  return appendTaskToMessage(queryClient, channelId, messageId, newest);
}

/**
 * `task:updated` (UL-285): the title or status of a task changed. Every plaque of that task in
 * the loaded feed of this channel shows the new values without a reload. A task key is unique in
 * its workspace only, so the feed is patched only when this channel's details are cached under
 * the event's workspace — the channel page always loads them. An event older than one already
 * applied is dropped. No read in flight is cancelled: cancelling one would lose the page it was
 * loading, and a read that started before the change is healed by the next refetch (ADR-0006).
 * Invalid payloads are ignored.
 */
export function applyTaskUpdatedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = TaskUpdatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:updated: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, task, version } = parsed.data;
  if (!recordTaskPlaque(queryClient, workspaceSlug, task, version).fresh) return;
  if (queryClient.getQueryData(getChannelGetByIdQueryKey(workspaceSlug, channelId)) === undefined) {
    return;
  }
  const queryKey = messagesQueryKey(channelId);
  const isStale = (message: MessageResponse) =>
    message.tasks?.some((plaque) => plaque.key === task.key && !samePlaque(plaque, task)) ?? false;
  const loaded = queryClient.getQueryData<ChannelMessagesData>(queryKey);
  if (!loaded?.pages.some((page) => page.messages.some(isStale))) return;
  queryClient.setQueryData<ChannelMessagesData>(queryKey, (current) => {
    if (!current) return current;
    const pages = current.pages.map((page) => {
      if (!page.messages.some(isStale)) return page;
      return {
        ...page,
        messages: page.messages.map((message) =>
          isStale(message)
            ? {
                ...message,
                tasks: message.tasks?.map((plaque) => (plaque.key === task.key ? task : plaque)),
              }
            : message,
        ),
      };
    });
    return pages.some((page, index) => page !== current.pages[index])
      ? { ...current, pages }
      : current;
  });
}

/**
 * Applies one live `message:deleted` or mutation response to the cached feed. Invalid payloads
 * and other channels are ignored.
 */
export function applyMessageDeletedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
): void {
  const parsed = MessageDeletedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('message:deleted: ignored an invalid payload', parsed.error);
    return;
  }
  const { message } = parsed.data;
  if (message.channelId !== channelId) return;
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (current) =>
    current ? applyMessageChange(current, message) : current,
  );
  patchUnreadWindows(queryClient, channelId, message, isStaleCopy);
}

/**
 * Edits one of the caller's own messages. On success the cached feed of the message's channel is
 * patched in place: only the matching message is replaced by the canonical response, order,
 * cursors and `hasMore` stay. On a version conflict that feed is invalidated so a background
 * refetch updates the rest of it, but the draft is kept. A message that is gone (deleted elsewhere)
 * invalidates that feed too, so its tombstone replaces the stale row.
 *
 * The channel comes from each request's variables, never from the hook's current props: the user
 * may have switched channels while a save was pending, and its answer belongs to the channel it
 * was sent to. The callbacks are hook-level (they belong to the mutation, not to one `mutate`
 * call), so they still run when the component that started the save has unmounted meanwhile.
 */
export function useEditMessage(callbacks: EditMessageCallbacks = {}) {
  const queryClient = useQueryClient();
  return useMessagesUpdate({
    mutation: {
      // Offline it fails at once: a paused one would lock the editor and go out by itself later.
      networkMode: 'always',
      onMutate: () => getSessionStamp(),
      onSuccess: async (message, variables, stamp) => {
        if (await replaceMessageInCache(queryClient, variables.channelId, message, stamp)) {
          callbacks.onSaved?.(message, variables);
        }
      },
      onError: (error, variables, stamp) => {
        if (stamp !== getSessionStamp()) return;
        const code = getApiErrorCode(error)?.code;
        if (code === 'message.version_conflict' || code === 'message.not_found') {
          void queryClient.invalidateQueries({ queryKey: messagesQueryKey(variables.channelId) });
        }
        callbacks.onError?.(error, variables);
      },
    },
  });
}

/** What the delete dialog learns from a delete, like `EditMessageCallbacks`. */
export interface DeleteMessageCallbacks {
  onDeleted?: (message: MessageResponse, variables: MessagesDeleteMutationVariables) => void;
  onError?: (error: unknown, variables: MessagesDeleteMutationVariables) => void;
}

/**
 * Soft-deletes one of the caller's own messages (UL-196). On success the cached row is replaced by
 * the tombstone the server returns, without a refetch.
 */
export function useDeleteMessage(callbacks: DeleteMessageCallbacks = {}) {
  const queryClient = useQueryClient();
  return useMessagesDelete({
    mutation: {
      onMutate: () => getSessionStamp(),
      onSuccess: async (message, variables, stamp) => {
        if (await replaceMessageInCache(queryClient, variables.channelId, message, stamp)) {
          callbacks.onDeleted?.(message, variables);
        }
      },
      onError: (error, variables, stamp) => {
        if (stamp !== getSessionStamp()) return;
        // The message is no longer visible to the caller (an own delete is idempotent, so this is
        // not a repeat): the feed is refreshed so the row shows what the server has.
        if (getApiErrorCode(error)?.code === 'message.not_found') {
          void queryClient.invalidateQueries({ queryKey: messagesQueryKey(variables.channelId) });
        }
        callbacks.onError?.(error, variables);
      },
    },
  });
}

/** The cached copy of a message of the feed, live events included. */
export function getCachedMessage(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
): MessageResponse | null {
  const data = queryClient.getQueryData<ChannelMessagesData>(messagesQueryKey(channelId));
  return data?.pages.flatMap((page) => page.messages).find(({ id }) => id === messageId) ?? null;
}

/**
 * Reads the stored version of one message by its `seq` (the page right after `seq - 1`, one row),
 * without touching the feed cache. The editor uses it after a version conflict to show the text
 * another tab saved, whether or not that message is still on the cached page. `null` when the
 * message is gone.
 */
export async function fetchLatestMessage(
  channelId: string,
  messageId: string,
  seq: string,
): Promise<MessageResponse | null> {
  const page = await messagesList(channelId, {
    afterSeq: (BigInt(seq) - 1n).toString(),
    limit: '1',
  });
  const message = page.messages.find((item) => item.id === messageId) ?? null;
  if (message?.deletedAt !== null) return null;
  return message;
}

export { sendAnnouncement, type SendAnnouncement } from './outgoing-messages';
export { buildFeedRows, keyOf, type FeedRow, type OutgoingMessage } from './outgoing-messages';
