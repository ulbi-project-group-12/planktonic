import type { QueryClient } from '@tanstack/react-query';
import type { ChannelUnread } from '@app/contracts';

/** Every sidebar list that carries unread counts (UL-229): project channels, DMs and groups. */
const UNREAD_LIST_KEY =
  /^\/api\/workspaces\/[^/]+\/(projects\/[^/]+\/channels|direct-messages|group-conversations)$/;

type ListEntry = ChannelUnread & { id?: string; channelId?: string };

/** Whether a query key is one of the sidebar lists that carry unread counts. */
export function isUnreadListKey(queryKey: readonly unknown[]): boolean {
  const [first] = queryKey;
  return typeof first === 'string' && UNREAD_LIST_KEY.test(first);
}

/**
 * The caller's cached unread state of one channel, from whichever sidebar list of the workspace has
 * it (UL-233). `undefined` while no list with the channel is loaded: the feed then opens at the
 * newest messages, as it would without unread ones.
 */
export function findChannelUnread(
  queryClient: QueryClient,
  workspaceSlug: string,
  channelId: string,
): ChannelUnread | undefined {
  const id = channelId.toLowerCase();
  const prefix = `/api/workspaces/${workspaceSlug}/`;
  const lists = queryClient.getQueriesData<ListEntry[]>({
    predicate: (query) =>
      isUnreadListKey(query.queryKey) && String(query.queryKey[0]).startsWith(prefix),
  });
  for (const [, entries] of lists) {
    const entry = entries?.find((item) => (item.id ?? item.channelId)?.toLowerCase() === id);
    if (entry) {
      const { lastReadSeq, unreadCount, mentionCount } = entry;
      return { lastReadSeq, unreadCount, mentionCount };
    }
  }
  return undefined;
}

/**
 * Rewrites the entry of `channelId` in every cached unread list (channel ids are unique across
 * workspaces, so no slug is needed). The server is the truth for the counts; these edits only
 * keep the sidebar current between list loads (UL-229, UL-230).
 */
function updateEntries(
  queryClient: QueryClient,
  channelId: string,
  update: (entry: ListEntry) => ListEntry,
): void {
  const id = channelId.toLowerCase();
  queryClient.setQueriesData<ListEntry[]>(
    {
      predicate: (query) => isUnreadListKey(query.queryKey),
    },
    (cached) =>
      cached?.map((entry) =>
        (entry.id ?? entry.channelId)?.toLowerCase() === id ? update(entry) : entry,
      ),
  );
}

/**
 * The channel was read up to `lastReadSeq`: a mark's reply, or `read:updated` from another tab
 * (UL-230). Only forward: an older pointer — a reply that lost a race, an event that arrived after
 * a fresher list load — changes nothing. The count drops by how far the pointer moved
 * (`unread = lastSeq − lastReadSeq`, seqs are gapless), never below the server's count if any.
 */
export function applyChannelRead(
  queryClient: QueryClient,
  state: { channelId: string; lastReadSeq: string; unreadCount?: number; mentionCount?: number },
): void {
  const next = BigInt(state.lastReadSeq);
  updateEntries(queryClient, state.channelId, (entry) => {
    const previous = BigInt(entry.lastReadSeq);
    if (next <= previous) return entry;
    // The count drops by how far the pointer moved. A server count is a floor, not the answer:
    // a message that arrived after the server computed it (a late mark reply) still counts.
    const moved = Math.max(0, entry.unreadCount - Number(next - previous));
    const unreadCount = Math.max(state.unreadCount ?? 0, moved);
    // Mentions are counted above the pointer too (UL-236), so a read moves both counters. The
    // server's count is the answer unless messages arrived after the server computed it (the
    // unread floor kept more than the server counted): a mention among them must not be lost, so
    // the cached count stays then. Mentions are unread messages, so never more than the unread
    // count: reading everything clears them as well.
    const newerThanServer = state.unreadCount !== undefined && unreadCount > state.unreadCount;
    const counted =
      state.mentionCount === undefined
        ? entry.mentionCount
        : newerThanServer
          ? Math.max(state.mentionCount, entry.mentionCount)
          : state.mentionCount;
    const mentionCount = Math.min(counted, unreadCount);
    return { ...entry, lastReadSeq: state.lastReadSeq, unreadCount, mentionCount };
  });
}

/**
 * `mention:new` (UL-236): a message with `seq` names the user in a channel this tab does not show.
 * A mention at or below the read pointer is already read and adds nothing. The message itself
 * arrives as `message:new` too and raises the unread count; the mention count stays within it.
 * Not idempotent on its own (a list load may already have counted the mention): the caller
 * reloads the lists after it, so the server count settles the badge.
 */
export function applyChannelMention(
  queryClient: QueryClient,
  mention: { channelId: string; seq: string },
): void {
  const seq = BigInt(mention.seq);
  updateEntries(queryClient, mention.channelId, (entry) => {
    if (seq <= BigInt(entry.lastReadSeq)) return entry;
    const unreadCount = Math.max(entry.unreadCount, Number(seq - BigInt(entry.lastReadSeq)));
    return { ...entry, unreadCount, mentionCount: Math.min(entry.mentionCount + 1, unreadCount) };
  });
}

/**
 * A message with `seq` arrived in a channel that is not open (UL-230): its counter becomes
 * `seq − lastReadSeq` unless it already says more. Idempotent, so a repeated event or one the
 * list load already counted adds nothing.
 */
export function applyChannelMessage(
  queryClient: QueryClient,
  message: { channelId: string; seq: string },
): void {
  const seq = BigInt(message.seq);
  updateEntries(queryClient, message.channelId, (entry) => {
    const unread = Number(seq - BigInt(entry.lastReadSeq));
    return unread > entry.unreadCount ? { ...entry, unreadCount: unread } : entry;
  });
}

/**
 * A list request still in flight read the database before the change just written into the cache
 * and would undo it when it lands: drop that answer and load the list again.
 */
export function refetchLoadingUnreadLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    predicate: (query) => isUnreadListKey(query.queryKey) && query.state.fetchStatus === 'fetching',
  });
}

/**
 * Channels open on this tab, by how many feeds show them. Their new messages are read on arrival
 * (the feed marks them), so they never bump the counter.
 */
const openChannels = new Map<string, number>();

export function registerOpenChannel(channelId: string): () => void {
  const id = channelId.toLowerCase();
  openChannels.set(id, (openChannels.get(id) ?? 0) + 1);
  return () => {
    const left = (openChannels.get(id) ?? 1) - 1;
    if (left > 0) openChannels.set(id, left);
    else openChannels.delete(id);
  };
}

export function isChannelOpen(channelId: string): boolean {
  return openChannels.has(channelId.toLowerCase());
}
