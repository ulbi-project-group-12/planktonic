import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { createStore, useStore } from 'zustand';
import { findChannelUnread } from '@/entities/channel';
import type { FeedRow } from './outgoing-messages';

/**
 * Where the «New» divider stands in the open channel (UL-232): the first seq that was unread when
 * the channel was opened, frozen for the whole visit. It is UI state, so it lives here and not in
 * the server cache: the counter in that cache drops to zero as the person reads, and a divider
 * that followed it would jump away from where reading started.
 *
 * - `undefined`: the channel's unread state is not known yet (the sidebar list has not loaded);
 * - `null`: nothing was unread at opening — no divider;
 * - a seq: the divider stands above the first message with this seq or higher.
 *
 * «Opening» is a visit: switching to the channel, a reload, a new tab. A reconnect, reading, new
 * messages and own sends keep it; switching to another channel and back sets it anew.
 */
interface DividerState {
  channelId: string | undefined;
  firstUnreadSeq: string | null | undefined;
}

export const dividerStore = createStore<DividerState>(() => ({
  channelId: undefined,
  firstUnreadSeq: undefined,
}));

/** Freezes the divider of `channelId` from its unread state, once per visit. */
export function freezeDivider(
  channelId: string,
  unread: { lastReadSeq: string; unreadCount: number } | undefined,
): void {
  const state = dividerStore.getState();
  if (state.channelId === channelId && state.firstUnreadSeq !== undefined) return;
  dividerStore.setState({
    channelId,
    firstUnreadSeq:
      unread === undefined
        ? undefined
        : unread.unreadCount > 0
          ? (BigInt(unread.lastReadSeq) + 1n).toString()
          : null,
  });
}

/** Starts a new visit: the next `freezeDivider` sets the divider again. */
export function openDividerVisit(channelId: string): void {
  dividerStore.setState({ channelId, firstUnreadSeq: undefined });
}

/** The frozen first unread seq of the open channel (see `DividerState`). */
export function useNewMessagesDivider(channelId: string): string | null | undefined {
  const queryClient = useQueryClient();

  useEffect(() => {
    openDividerVisit(channelId);
    freezeDivider(channelId, findChannelUnread(queryClient, channelId));
    // The sidebar list may load after the channel: freeze on the first cache update that has it.
    return queryClient.getQueryCache().subscribe(() => {
      if (dividerStore.getState().firstUnreadSeq !== undefined) return;
      freezeDivider(channelId, findChannelUnread(queryClient, channelId));
    });
  }, [channelId, queryClient]);

  return useFrozenFirstUnread(channelId);
}

/** The same without a visit of its own, for the rest of the page: the feed starts the visit. */
export function useFrozenFirstUnread(channelId: string): string | null | undefined {
  return useStore(dividerStore, (state) => frozenFirstUnread(channelId, state));
}

export function frozenFirstUnread(
  channelId: string,
  state = dividerStore.getState(),
): string | null | undefined {
  return state.channelId === channelId ? state.firstUnreadSeq : undefined;
}

/**
 * The key of the feed row the divider stands above: the first loaded message at or after the
 * frozen seq, but only when the boundary is inside what is loaded — an older message is loaded
 * too, or there is no older history — so it never sits above a page that merely starts later.
 *
 * The frozen seq is only the first position above the pointer. Own rows there were never unread
 * (UL-787), so the divider advances over them while the loaded rows are contiguous enough to prove
 * authorship. A gap stops that proof: the fallback stays at the earliest loaded position, the
 * conservative side that cannot visually skip a foreign unread row hidden in the gap.
 */
export function dividerRowKey(
  rows: readonly FeedRow[],
  firstUnreadSeq: string | null | undefined,
  hasOlder: boolean,
  currentUserId?: string,
): string | undefined {
  if (firstUnreadSeq === null || firstUnreadSeq === undefined) return undefined;
  const boundary = BigInt(firstUnreadSeq);
  const confirmed = rows.filter((row) => row.status === 'confirmed');
  const firstIndex = confirmed.findIndex((row) => BigInt(row.message.seq) >= boundary);
  if (firstIndex < 0) return undefined;
  const first = confirmed[firstIndex];
  if (first === undefined) return undefined;
  const olderLoaded = confirmed.slice(0, firstIndex).length > 0;
  if (!olderLoaded && hasOlder) return undefined;

  let target = first;
  if (currentUserId !== undefined && BigInt(first.message.seq) === boundary) {
    const me = currentUserId.toLowerCase();
    let expected = boundary;
    let index = firstIndex;
    for (;;) {
      const row = confirmed[index];
      if (row === undefined || BigInt(row.message.seq) !== expected) break;
      if (row.message.authorId.toLowerCase() !== me) {
        target = row;
        break;
      }
      expected += 1n;
      index += 1;
    }
  }
  return target.key;
}
