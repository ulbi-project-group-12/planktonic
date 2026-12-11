import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { ChannelUnread, MarkChannelReadResponse } from '@app/contracts';
import { channelMarkRead } from '@/shared/api';

/** Every sidebar list that carries unread counts (UL-229): project channels, DMs and groups. */
const UNREAD_LIST_KEY =
  /^\/api\/workspaces\/([^/]+)\/(projects\/[^/]+\/channels|direct-messages|group-conversations)$/;

type ListEntry = ChannelUnread & { id?: string; channelId?: string };

function isUnreadList(queryKey: readonly unknown[], workspaceSlug: string): boolean {
  const [first] = queryKey;
  return typeof first === 'string' && UNREAD_LIST_KEY.exec(first)?.[1] === workspaceSlug;
}

/**
 * Writes a stored read state into every cached list of the workspace that has the channel, so the
 * badge goes away without a refetch. Only forward: a reply that lost a race with a newer list
 * load or with another tab's mark never brings an older pointer back.
 */
export function applyChannelRead(
  queryClient: QueryClient,
  workspaceSlug: string,
  state: MarkChannelReadResponse,
): void {
  const id = state.channelId.toLowerCase();
  queryClient.setQueriesData<ListEntry[]>(
    {
      predicate: (query) => isUnreadList(query.queryKey, workspaceSlug),
    },
    (cached) =>
      cached?.map((entry) =>
        (entry.id ?? entry.channelId)?.toLowerCase() === id &&
        BigInt(state.lastReadSeq) >= BigInt(entry.lastReadSeq)
          ? { ...entry, lastReadSeq: state.lastReadSeq, unreadCount: state.unreadCount }
          : entry,
      ),
  );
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
  const lists = queryClient.getQueriesData<ListEntry[]>({
    predicate: (query) => {
      const [first] = query.queryKey;
      return typeof first === 'string' && UNREAD_LIST_KEY.exec(first)?.[1] === workspaceSlug;
    },
  });
  for (const [, entries] of lists) {
    const entry = entries?.find((item) => (item.id ?? item.channelId)?.toLowerCase() === id);
    if (entry) return { lastReadSeq: entry.lastReadSeq, unreadCount: entry.unreadCount };
  }
  return undefined;
}

/**
 * Marks the open channel read up to `latestSeq`, the newest message the feed shows (UL-229). The
 * simple rule for now: having the channel open is reading it; UL-231 adds the visibility and focus
 * conditions. A mark goes out only when the seq grows, so re-renders and older pages send nothing.
 * A failed mark is not retried: the next message, or the next visit, sends a newer one, and the
 * server keeps the highest.
 */
export function useMarkChannelRead(
  workspaceSlug: string,
  channelId: string,
  latestSeq: string | undefined,
): void {
  const queryClient = useQueryClient();
  const sentRef = useRef<{ channelId: string; seq: bigint } | undefined>(undefined);

  // A plain request, not a mutation: its state is of no interest to the feed, and subscribing to
  // it would re-render the whole feed on every mark.
  useEffect(() => {
    if (latestSeq === undefined) return;
    const seq = BigInt(latestSeq);
    const previous = sentRef.current;
    if (previous?.channelId === channelId && previous.seq >= seq) return;
    sentRef.current = { channelId, seq };
    channelMarkRead(channelId, { seq: latestSeq }).then(
      (state) => {
        applyChannelRead(queryClient, workspaceSlug, state);
        // A list still loading was computed before this mark and would bring the badge back:
        // drop that answer and load the list again.
        void queryClient.invalidateQueries({
          predicate: (query) =>
            isUnreadList(query.queryKey, workspaceSlug) && query.state.fetchStatus === 'fetching',
        });
      },
      () => undefined,
    );
  }, [channelId, latestSeq, queryClient, workspaceSlug]);
}
