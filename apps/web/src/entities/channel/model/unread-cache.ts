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
  state: { channelId: string; lastReadSeq: string; unreadCount?: number },
): void {
  const next = BigInt(state.lastReadSeq);
  updateEntries(queryClient, state.channelId, (entry) => {
    const previous = BigInt(entry.lastReadSeq);
    if (next <= previous) return entry;
    // The count drops by how far the pointer moved. A server count is a floor, not the answer:
    // a message that arrived after the server computed it (a late mark reply) still counts.
    const moved = Math.max(0, entry.unreadCount - Number(next - previous));
    const unreadCount = Math.max(state.unreadCount ?? 0, moved);
    return { ...entry, lastReadSeq: state.lastReadSeq, unreadCount };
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
 * The caller's unread state of a channel as the cached sidebar lists know it (UL-232), or
 * `undefined` while no loaded list has the channel.
 */
export function findChannelUnread(
  queryClient: QueryClient,
  channelId: string,
): ChannelUnread | undefined {
  const id = channelId.toLowerCase();
  for (const [, data] of queryClient.getQueriesData<ListEntry[]>({
    predicate: (query) => isUnreadListKey(query.queryKey),
  })) {
    const entry = data?.find((item) => (item.id ?? item.channelId)?.toLowerCase() === id);
    if (entry) return { lastReadSeq: entry.lastReadSeq, unreadCount: entry.unreadCount };
  }
  return undefined;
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
