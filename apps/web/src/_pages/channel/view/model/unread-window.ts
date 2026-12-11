import { useState } from 'react';
import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  type UseInfiniteQueryResult,
  useQueryClient,
} from '@tanstack/react-query';
import type { ChannelUnread, MessageResponse } from '@app/contracts';
import { findChannelUnread, useGroupConversations } from '@/entities/channel';
import {
  messagesList,
  type MessagesList200,
  useChannelList,
  useChannelListDirectMessages,
} from '@/shared/api';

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

/**
 * Where the window opens, if anywhere: at `lastReadSeq + 1` when the unread messages do not fit on
 * the live feed's first page, so the reader would otherwise land below them. `null` keeps the live
 * feed, at the newest messages (no unread state known, nothing unread, or all of it on one page).
 */
export function firstUnreadTarget(
  unread: Pick<ChannelUnread, 'lastReadSeq' | 'unreadCount'> | undefined,
  livePageSize: number,
): string | null {
  if (!unread || unread.unreadCount <= livePageSize) return null;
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
 * The window around `aroundSeq`, or an idle query while it is `null`. A snapshot paged on demand:
 * no refetch on focus or on an interval (a refetch would reload every page and move the reader),
 * and dropped as soon as the reader leaves it.
 */
export type UnreadWindowQuery = UseInfiniteQueryResult<{ messages: MessagesList200['messages'] }>;

export function useUnreadWindow(channelId: string, aroundSeq: string | null): UnreadWindowQuery {
  // The page param is the whole cursor union: later pages are fetched with the other two cursors.
  return useInfiniteQuery<
    MessagesList200,
    Error,
    { messages: MessagesList200['messages'] },
    ReturnType<typeof unreadWindowKey>,
    UnreadWindowCursor
  >({
    queryKey: unreadWindowKey(channelId, aroundSeq ?? ''),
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
    queryFn: ({ pageParam, signal }) =>
      messagesList(channelId, { ...pageParam, limit: String(UNREAD_WINDOW_LIMIT) }, { signal }),
  });
}

/**
 * Which window the open channel shows. Decided once per channel, from the unread state of the
 * sidebar list that carries the channel: its project's channel list, or the DM and group lists for
 * a conversation. Until that list has answered (a reload, a new tab or a direct link open the
 * channel before the sidebar has loaded), the decision is `pending`, and the feed must not mark the
 * channel read meanwhile: opening it marks it read right away (UL-229), and the unread position
 * would be gone before it was known. A list that failed decides "no window". `leave` returns to
 * the live feed for the rest of the visit.
 *
 * `jumpTo` (a search hit, UL-366) wins over the unread position: the window opens there at once,
 * with no wait for the sidebar lists. A new `jumpTo` in the same channel opens a new window.
 */
export function useUnreadWindowTarget(
  workspaceSlug: string,
  channelId: string,
  scope: { projectKey: string | null; isConversation: boolean },
  livePageSize: number,
  jumpTo: string | null = null,
): { aroundSeq: string | null; pending: boolean; leave: () => void } {
  const queryClient = useQueryClient();
  // The same queries the sidebar runs: shared from the cache, and their answers re-render this.
  const channels = useChannelList(workspaceSlug, scope.projectKey ?? '', {
    query: { enabled: scope.projectKey !== null },
  });
  const directMessages = useChannelListDirectMessages(workspaceSlug, {
    query: { enabled: scope.isConversation },
  });
  const groups = useGroupConversations(workspaceSlug, scope.isConversation);
  const settled = (query: { isSuccess: boolean; isError: boolean }) =>
    query.isSuccess || query.isError;
  const listsSettled = scope.isConversation
    ? settled(directMessages) && settled(groups)
    : scope.projectKey === null || settled(channels);

  const opened = (): {
    channelId: string;
    jumpTo: string | null;
    aroundSeq: string | null;
    pending: boolean;
  } =>
    jumpTo === null
      ? { channelId, jumpTo, aroundSeq: null, pending: true }
      : { channelId, jumpTo, aroundSeq: jumpTo, pending: false };
  const [target, setTarget] = useState(opened);
  let current = target;
  if (current.channelId !== channelId || current.jumpTo !== jumpTo) {
    current = opened();
  }
  if (current.pending) {
    const unread = findChannelUnread(queryClient, channelId, workspaceSlug);
    if (unread !== undefined || listsSettled) {
      current = {
        channelId,
        jumpTo,
        aroundSeq: firstUnreadTarget(unread, livePageSize),
        pending: false,
      };
    }
  }
  if (current !== target) setTarget(current);
  return {
    aroundSeq: current.aroundSeq,
    pending: current.pending,
    leave: () => {
      setTarget({ channelId, jumpTo, aroundSeq: null, pending: false });
    },
  };
}

function keepWindowExtras(cached: MessageResponse, message: MessageResponse): MessageResponse {
  let next = message;
  if (next.tasks === undefined && cached.tasks !== undefined) {
    next = { ...next, tasks: cached.tasks };
  }
  if (next.reactions === undefined && cached.reactions !== undefined && next.deletedAt === null) {
    next = { ...next, reactions: cached.reactions };
  }
  return next;
}

/** Replaces `message` in a window page set; `keep` says whether a cached copy wins over it. */
function patchPages(
  data: UnreadWindowData,
  message: MessageResponse,
  keep: (cached: MessageResponse, incoming: MessageResponse) => boolean,
): UnreadWindowData {
  const pages = data.pages.map((page) => {
    const cached = page.messages.find((item) => item.id === message.id);
    if (cached === undefined || keep(cached, message)) return page;
    return {
      ...page,
      // A mutation answer carries no task plaques (UL-284) or reaction chips (UL-246): the cached
      // ones stay, except chips on a tombstone.
      messages: page.messages.map((item) =>
        item.id === message.id ? keepWindowExtras(item, message) : item,
      ),
    };
  });
  return pages.some((page, index) => page !== data.pages[index]) ? { ...data, pages } : data;
}

/** Applies an edited or deleted message to every open window of its channel. */
export function patchUnreadWindows(
  queryClient: QueryClient,
  channelId: string,
  message: MessageResponse,
  keep: (cached: MessageResponse, incoming: MessageResponse) => boolean,
): void {
  queryClient.setQueriesData<UnreadWindowData>(
    { queryKey: unreadWindowsKey(channelId) },
    (current) => (current ? patchPages(current, message, keep) : current),
  );
}
