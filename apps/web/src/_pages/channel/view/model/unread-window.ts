import { useState } from 'react';
import {
  type InfiniteData,
  type QueryClient,
  replaceEqualDeep,
  useInfiniteQuery,
  type UseInfiniteQueryResult,
  useQueryClient,
} from '@tanstack/react-query';
import { type ChannelUnread, isStaleCopy, type MessageResponse } from '@app/contracts';
import { findChannelUnread, isOwnForUnread, useGroupConversations } from '@/entities/channel';
import {
  messagesList,
  type MessagesList200,
  useChannelList,
  useChannelListDirectMessages,
} from '@/shared/api';
import {
  followRead,
  keepReadOnlyFields,
  noteMessageChange,
  type QueryRead,
  readUnderWay,
  withNewerPages,
} from './message-copies';

/**
 * A window of the channel's history around its first unread message (UL-233), apart from the live
 * feed. The live feed (`messages.ts`) holds the newest messages and keeps them current; this window
 * opens somewhere in the middle of the history, pages older and newer from there, and hands back to
 * the live feed once it reaches the newest messages.
 *
 * New messages are never appended to the window: between its newest row and the live tail there
 * may be messages it has not loaded, and a live one appended there would hide that gap. The window
 * pages forward to them instead. Edits and deletes do reach it (`patchUnreadWindows`), so a row
 * that the live feed shows changed is not shown stale here.
 */

/** Messages per window page; the first page is split around the unread seq (`aroundSplit`). */
export const UNREAD_WINDOW_LIMIT = 50;
/** Pages kept in memory; paging further drops the pages at the other end, like the live feed. */
export const UNREAD_WINDOW_MAX_PAGES = 10;

export type UnreadWindowCursor =
  { aroundSeq: string } | { beforeSeq: string } | { afterSeq: string };
type UnreadWindowData = InfiniteData<MessagesList200, UnreadWindowCursor>;

const WINDOW_KEY = 'channel-unread-window';

/** Every window of one channel, whatever seq it opened at: what live edits and deletes patch. */
export function unreadWindowsKey(channelId: string) {
  return [WINDOW_KEY, channelId.toLowerCase()] as const;
}

export function unreadWindowKey(channelId: string, aroundSeq: string) {
  return [...unreadWindowsKey(channelId), aroundSeq] as const;
}

/** What tells a message's position and whether it is the reader's own (`isOwnForUnread`). */
export type SeqAndAuthor = Pick<
  MessageResponse,
  'seq' | 'authorId' | 'pullRequest' | 'isPullRequest'
>;

/**
 * One row per position, in order. Live and window rows can both contain one position. Normally the
 * copies agree; if a racing copy disagrees, treating the position as foreign is the safe direction.
 */
export function uniqueBySeq(
  messages: readonly SeqAndAuthor[],
  currentUserId: string,
): SeqAndAuthor[] {
  const byPosition = new Map<string, SeqAndAuthor>();
  for (const message of messages) {
    if (byPosition.has(message.seq) && isOwnForUnread(message, currentUserId)) continue;
    byPosition.set(message.seq, message);
  }
  return [...byPosition.values()].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
}

/**
 * The positions of the reader's own messages, which the read tracker passes without showing them. Not
 * one that another copy says is foreign.
 */
export function ownSeqs(messages: readonly SeqAndAuthor[], currentUserId: string): string[] {
  return uniqueBySeq(messages, currentUserId)
    .filter((message) => isOwnForUnread(message, currentUserId))
    .map(({ seq }) => seq);
}

/**
 * The first foreign unread position when `messages` prove it: they must cover every seq position
 * from the first loaded one through that position, because seq is gapless and an unloaded position
 * may be a foreign message. `null` means the loaded rows do not prove where the first unread is —
 * either they do not reach `lastReadSeq + 1`, a gap intervenes, or authorship is not known yet.
 */
export function firstUnreadInLoaded(
  messages: readonly SeqAndAuthor[],
  lastReadSeq: string,
  currentUserId: string | undefined,
): string | null {
  if (currentUserId === undefined || messages.length === 0) return null;
  const boundary = BigInt(lastReadSeq) + 1n;
  const rows = uniqueBySeq(messages, currentUserId);
  const firstRow = rows[0];
  if (firstRow === undefined) return null;
  const first = BigInt(firstRow.seq);
  if (first > boundary) return null;
  let expected = first;
  for (const message of rows) {
    const seq = BigInt(message.seq);
    if (seq < expected) continue;
    if (seq !== expected) return null;
    if (seq >= boundary && !isOwnForUnread(message, currentUserId)) return message.seq;
    expected = seq + 1n;
  }
  return null;
}

/**
 * Whether `messages` lack some of the unread ones: they hold fewer foreign rows above the pointer
 * than the count says. So does a cached page the channel has outgrown since the last visit.
 */
function missesUnread(
  messages: readonly SeqAndAuthor[],
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'>,
  currentUserId: string,
): boolean {
  const read = BigInt(unread.lastReadSeq);
  const loaded = uniqueBySeq(messages, currentUserId).filter(
    (message) => BigInt(message.seq) > read && !isOwnForUnread(message, currentUserId),
  );
  return loaded.length < unread.unreadCount;
}

/** Whether `messages` hold every position above the pointer up to their newest one. */
function reachesEndWithoutGap(messages: readonly SeqAndAuthor[], lastReadSeq: string): boolean {
  const above = [...new Set(messages.map(({ seq }) => BigInt(seq)))].filter(
    (seq) => seq > BigInt(lastReadSeq),
  );
  return above.every((seq) => seq <= BigInt(lastReadSeq) + BigInt(above.length));
}

/**
 * Where the window opens, if anywhere. The unread count is deliberately not a distance (UL-787):
 * the live feed may stay open only when its loaded rows prove that they contain the first foreign
 * message above `lastReadSeq`, at most one page from the end, where the feed opens (UL-808): a feed
 * with loaded history can hold it much further up. Otherwise the window opens at the first position
 * above the pointer; under the server invariant that position is foreign, and if an older explicit
 * mark made it the reader's own row the window simply starts immediately before the first foreign
 * row.
 */
export function firstUnreadTarget(
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined,
  liveMessages: readonly SeqAndAuthor[] | undefined,
  currentUserId: string | undefined,
): string | null {
  if (!unread || unread.unreadCount === 0) return null;
  const first =
    liveMessages && firstUnreadInLoaded(liveMessages, unread.lastReadSeq, currentUserId);
  if (
    liveMessages &&
    first &&
    liveMessages.filter(({ seq }) => BigInt(seq) >= BigInt(first)).length <= UNREAD_WINDOW_LIMIT
  ) {
    return null;
  }
  return (BigInt(unread.lastReadSeq) + 1n).toString();
}

/**
 * The cursor of the page before the window's oldest page, `undefined` at the channel's start.
 * An after page is first only once the older pages were dropped to `maxPages`: older ones exist.
 */
export function olderWindowCursor(
  first: MessagesList200,
  cursor: UnreadWindowCursor,
): UnreadWindowCursor | undefined {
  const oldest = first.messages[0];
  if (!oldest) return undefined;
  if ('afterSeq' in cursor) return { beforeSeq: oldest.seq };
  return first.hasMore ? { beforeSeq: oldest.seq } : undefined;
}

/**
 * The cursor of the page after the window's newest page, `undefined` once the window reached the
 * newest message. A before page is last only once the newer pages were dropped: newer ones exist.
 */
export function newerWindowCursor(
  last: MessagesList200,
  cursor: UnreadWindowCursor,
): UnreadWindowCursor | undefined {
  const newest = last.messages.at(-1);
  if (!newest) return undefined;
  if ('beforeSeq' in cursor) return { afterSeq: newest.seq };
  const more = 'aroundSeq' in cursor ? last.hasMoreAfter === true : last.hasMore;
  return more ? { afterSeq: newest.seq } : undefined;
}

function selectWindow(data: UnreadWindowData) {
  return { messages: data.pages.flatMap((page) => page.messages) };
}

/**
 * The result of a read with what has changed since it began. Paging brings one page and the others
 * as they were when it was asked for: those are taken from the cache, where events have patched them.
 */
function mergeWindowRead(
  current: UnreadWindowData | undefined,
  incoming: UnreadWindowData,
  read: QueryRead,
): UnreadWindowData {
  // A write into the cache by hand.
  if (!incoming.pages.some((page) => read.pages.has(page))) return incoming;
  const answered = read.withHeard(incoming).pages;
  const pages = incoming.pages.map((page, index) => {
    const cursor = incoming.pageParams[index];
    const cached = current?.pages.find((_, at) => current.pageParams[at] === cursor);
    return read.pages.has(page) ? (answered[index] ?? page) : (cached ?? page);
  });
  return withNewerPages(current, { ...incoming, pages }, read.changes());
}

/**
 * The window around `aroundSeq`, or an idle query while it is `null`. A snapshot paged on demand:
 * no refetch on focus or on an interval (a refetch would reload every page and move the reader),
 * and dropped as soon as the reader leaves it.
 */
export type UnreadWindowQuery = UseInfiniteQueryResult<{ messages: MessagesList200['messages'] }>;

export function useUnreadWindow(channelId: string, aroundSeq: string | null): UnreadWindowQuery {
  const queryClient = useQueryClient();
  const queryKey = unreadWindowKey(channelId, aroundSeq ?? '');
  // The page param is the whole cursor union: later pages are fetched with the other two cursors.
  return useInfiniteQuery<
    MessagesList200,
    Error,
    { messages: MessagesList200['messages'] },
    ReturnType<typeof unreadWindowKey>,
    UnreadWindowCursor
  >({
    queryKey,
    enabled: aroundSeq !== null,
    initialPageParam: { aroundSeq: aroundSeq ?? '1' },
    getPreviousPageParam: (first, _pages, cursor) => olderWindowCursor(first, cursor),
    getNextPageParam: (last, _pages, cursor) => newerWindowCursor(last, cursor),
    maxPages: UNREAD_WINDOW_MAX_PAGES,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    select: selectWindow,
    queryFn: async ({ pageParam, signal }) => {
      const read = followRead(queryClient, queryKey, signal, channelId);
      const page = await messagesList(
        channelId,
        { ...pageParam, limit: String(UNREAD_WINDOW_LIMIT) },
        { signal },
      );
      return read.take(page);
    },
    structuralSharing: (previous, next) => {
      // The observer shares the selected rows here too.
      const read =
        next && typeof next === 'object' && 'pages' in next
          ? readUnderWay(queryClient, queryKey)
          : undefined;
      return replaceEqualDeep(
        previous,
        read
          ? mergeWindowRead(
              previous as UnreadWindowData | undefined,
              next as UnreadWindowData,
              read,
            )
          : next,
      );
    },
  });
}

/**
 * Which window the open channel shows. Decided once per channel, from two facts rather than from
 * the count-as-distance arithmetic UL-787 removed: the unread state of the sidebar list that
 * carries the channel, and whether the newest feed page loaded here reaches and contains the first
 * foreign unread message. Until both are known (a reload, a new tab or a direct link open the
 * channel before the sidebar or feed has loaded), and until the current user is known enough to
 * tell foreign rows from own ones, the decision is `pending`, and the feed must not mark the
 * channel read meanwhile. A list that failed decides "no window"; without the stored pointer
 * the read tracker stays inactive rather than guessing. A feed failure cannot prove the first
 * unread, so the safe fallback is the window at the first position above the pointer. A page
 * cached by an earlier visit can hold the first unread message and still end long before the newest
 * one: the refresh every opening starts would take it away, so the decision waits for that (UL-808).
 * After a failed refresh the cached rows can be read meanwhile, unless a live message has come
 * after a gap: reading that one would mark the gap read. The next refresh that succeeds decides
 * from where the reader has got to.
 * `leave` returns to the live feed for the rest of the visit.
 *
 * `jumpTo` (a search hit, UL-366) wins over the unread position: the window opens there at once,
 * but `pending` still says whether the read pointer is known. A new `jumpTo` in the same channel
 * opens a new window. `open` is the same kind of explicit jump to the first unread message. Each of
 * them has a new `revision`, which remounts the window even when the seq did not change. With `page`, the answer around
 * that seq which the caller already has (a link to a message, UL-861), the window asks for nothing.
 */
export function useUnreadWindowTarget(
  workspaceSlug: string,
  channelId: string,
  scope: { projectKey: string | null; isConversation: boolean },
  liveFeed: {
    messages: readonly SeqAndAuthor[] | undefined;
    settled: boolean;
    /** The last request for the feed failed. A live event written into the cache is no answer. */
    failed: boolean;
    /** The newest end is being read from the server, or will be once the network is back. */
    refreshing: boolean;
    /** The cache holds a pinned history page. Opening the channel goes back to the newest one. */
    viewingHistory: boolean;
  },
  currentUserId: string | undefined,
  jumpTo: string | null = null,
): {
  aroundSeq: string | null;
  pending: boolean;
  revision: number;
  unread: ChannelUnread | undefined;
  leave: () => void;
  open: (seq: string, page?: MessagesList200) => void;
} {
  const queryClient = useQueryClient();
  // The same queries the sidebar runs: shared from the cache, and their answers re-render this.
  const channels = useChannelList(workspaceSlug, scope.projectKey ?? '', {
    query: { enabled: scope.projectKey !== null },
  });
  const directMessages = useChannelListDirectMessages(workspaceSlug, {
    query: { enabled: scope.isConversation },
  });
  const groups = useGroupConversations(workspaceSlug, scope.isConversation);
  // Reading `data` is what subscribes this component to it (tracked query properties): the pointer
  // and the count below change with marks and live events long after the lists have loaded.
  const settled = (query: { data: unknown; isError: boolean }) =>
    query.data !== undefined || query.isError;
  const listsSettled = scope.isConversation
    ? settled(directMessages) && settled(groups)
    : scope.projectKey === null || settled(channels);
  const unread = findChannelUnread(queryClient, channelId, workspaceSlug);
  const unreadReady = unread !== undefined || listsSettled;
  interface TargetState {
    channelId: string;
    jumpTo: string | null;
    aroundSeq: string | null;
    decided: boolean;
    /** The unread state was known once. A list that leaves the cache later (UL-1115) changes nothing. */
    unreadKnown: boolean;
    revision: number;
    /** The refresh of the feed that opening the channel starts. */
    refresh: 'due' | 'running' | 'done';
    /** A request for the feed failed, and no refresh has succeeded since. */
    failed: boolean;
    /** The channel opened on a pinned history page. */
    fromHistory: boolean;
  }
  const opened = (): TargetState => ({
    channelId,
    jumpTo,
    aroundSeq: jumpTo,
    decided: jumpTo !== null,
    unreadKnown: false,
    revision: 0,
    refresh: 'due',
    failed: false,
    fromHistory: liveFeed.viewingHistory,
  });
  const [target, setTarget] = useState<TargetState>(opened);
  let current = target;
  if (current.channelId !== channelId || current.jumpTo !== jumpTo) {
    // Never the revision of an earlier window: one opened at the same seq again is another one.
    current = { ...opened(), revision: current.revision + 1 };
  }
  if (unreadReady && !current.unreadKnown) current = { ...current, unreadKnown: true };
  if (!current.decided) {
    if (liveFeed.failed && !current.failed) current = { ...current, failed: true };
    if (liveFeed.refreshing && current.refresh === 'due') {
      current = { ...current, refresh: 'running' };
    } else if (!liveFeed.refreshing && current.refresh === 'running') {
      current = liveFeed.failed
        ? { ...current, refresh: 'due' }
        : { ...current, refresh: 'done', failed: false };
    }
  }
  const failed = current.failed && !liveFeed.viewingHistory;
  // A channel visited before opens on its cached page, which may end before the first unread
  // message. That page says nothing about how far the unread is from the live end: wait for it.
  const newestLive = liveFeed.messages?.at(-1);
  const liveIsBehind =
    !failed &&
    !liveFeed.viewingHistory &&
    newestLive !== undefined &&
    unread !== undefined &&
    unread.unreadCount > 0 &&
    BigInt(newestLive.seq) <= BigInt(unread.lastReadSeq);
  const outgrown =
    current.refresh !== 'done' &&
    (!liveFeed.viewingHistory || current.fromHistory) &&
    liveFeed.messages !== undefined &&
    unread !== undefined &&
    currentUserId !== undefined &&
    firstUnreadInLoaded(liveFeed.messages, unread.lastReadSeq, currentUserId) !== null &&
    missesUnread(liveFeed.messages, unread, currentUserId);
  if (
    !current.decided &&
    unreadReady &&
    liveFeed.settled &&
    !liveIsBehind &&
    !outgrown &&
    currentUserId !== undefined
  ) {
    current = {
      ...current,
      aroundSeq: firstUnreadTarget(unread, liveFeed.messages, currentUserId),
      decided: true,
    };
  }
  const readable =
    failed &&
    outgrown &&
    liveFeed.messages !== undefined &&
    reachesEndWithoutGap(liveFeed.messages, unread.lastReadSeq);
  if (current !== target) setTarget(current);
  return {
    aroundSeq: current.aroundSeq,
    pending: !current.unreadKnown || (!current.decided && !readable),
    revision: current.revision,
    unread,
    leave: () => {
      setTarget((state) =>
        state.decided && state.aroundSeq === null
          ? state
          : { ...state, aroundSeq: null, decided: true },
      );
    },
    open: (seq, page) => {
      // A window already open at this seq may have dropped the page that holds it (`maxPages`).
      const key = unreadWindowKey(channelId, seq);
      const cached = queryClient.getQueryData<UnreadWindowData>(key);
      const holdsSeq = cached?.pages.some(({ messages }) => messages.some((r) => r.seq === seq));
      if (page && !holdsSeq) {
        // Dropped with the window like one it loaded itself: the default would keep it for minutes,
        // and a cache entry never takes a shorter time later.
        queryClient.setQueryDefaults([WINDOW_KEY], { gcTime: 0 });
        queryClient.setQueryData<UnreadWindowData>(key, {
          pages: [page],
          pageParams: [{ aroundSeq: seq }],
        });
      } else if (page && cached) {
        // The window has the rows already, and where the reader is among them. It is never read
        // again by itself, so it takes what the page knows better: an edit whose event was lost.
        queryClient.setQueryData<UnreadWindowData>(
          key,
          page.messages.reduce((data, row) => patchPages(data, row, isStaleCopy, true), cached),
        );
      } else if (cached && !holdsSeq) {
        void queryClient.resetQueries({ queryKey: key, exact: true });
      }
      setTarget((state) => ({
        ...state,
        channelId,
        jumpTo,
        aroundSeq: seq,
        decided: true,
        revision: state.revision + 1,
      }));
    },
  };
}

/** Replaces `message` in a window page set; `keep` says whether a cached copy wins over it. */
function patchPages(
  data: UnreadWindowData,
  message: MessageResponse,
  keep: (cached: MessageResponse, incoming: MessageResponse) => boolean,
  fromHistory = false,
): UnreadWindowData {
  const pages = data.pages.map((page) => {
    const cached = page.messages.find((item) => item.id === message.id);
    if (cached === undefined || keep(cached, message)) return page;
    return {
      ...page,
      messages: page.messages.map((item) =>
        item.id === message.id ? keepReadOnlyFields(item, message, fromHistory) : item,
      ),
    };
  });
  return pages.some((page, index) => page !== data.pages[index]) ? { ...data, pages } : data;
}

/**
 * Applies an edited or deleted message to every open window of its channel. A page that is still
 * being read for one gets it as it opens (`followMessageChanges`).
 */
export function patchUnreadWindows(
  queryClient: QueryClient,
  channelId: string,
  message: MessageResponse,
  keep: (cached: MessageResponse, incoming: MessageResponse) => boolean,
): void {
  noteMessageChange(queryClient, channelId, message);
  queryClient.setQueriesData<UnreadWindowData>(
    { queryKey: unreadWindowsKey(channelId) },
    (current) => (current ? patchPages(current, message, keep) : current),
  );
}
