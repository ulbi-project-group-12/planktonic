import type { QueryClient } from '@tanstack/react-query';
import type { MessageResponse } from '@app/contracts';
import { createStore, type StoreApi } from 'zustand';

interface NewMessagesState {
  count: number;
  /**
   * What the live view has loaded: every seq up to `seenThrough`, plus `seenAhead` above a gap.
   * A message outside it never reached the live view, so the history view counts it as new.
   */
  seenThrough: bigint | undefined;
  seenAhead: ReadonlySet<bigint>;
  isReadingHistory: boolean;
  /** Whether the reader holds the feed: no row may leave it then, or the others would move. */
  isHeld: boolean;
  /** An own message waits below a page of history: the feed goes there once nothing holds it. */
  returnsOnceFree: boolean;
  historyIds: ReadonlySet<string>;
  /**
   * Where the history count's catch-up stopped: every message from `seenThrough` to `afterSeq`
   * has been read, so the next recovery reads only what comes after it. Valid only for the
   * `seenThrough` it was read from; `clear` drops it with the count.
   */
  historyCursor: { seenThrough: bigint; afterSeq: string } | undefined;
  addHistoryMessages: (messages: readonly MessageResponse[]) => void;
  clear: () => void;
}

const NO_HISTORY_IDS: ReadonlySet<string> = new Set();
const NO_SEEN_AHEAD: ReadonlySet<bigint> = new Set();

/** Whether the message never reached the live view (see `seenThrough`). */
export function isUnseenMessage(
  state: Pick<NewMessagesState, 'seenThrough' | 'seenAhead'>,
  message: MessageResponse,
): boolean {
  const seq = BigInt(message.seq);
  return state.seenThrough !== undefined && seq > state.seenThrough && !state.seenAhead.has(seq);
}
const stores = new WeakMap<QueryClient, Map<string, StoreApi<NewMessagesState>>>();

export function getNewMessagesStore(queryClient: QueryClient, channelId: string) {
  let channels = stores.get(queryClient);
  if (!channels) {
    channels = new Map();
    stores.set(queryClient, channels);
  }
  let store = channels.get(channelId);
  if (!store) {
    store = createStore<NewMessagesState>()((set) => ({
      count: 0,
      seenThrough: undefined,
      seenAhead: NO_SEEN_AHEAD,
      isReadingHistory: false,
      isHeld: false,
      returnsOnceFree: false,
      historyIds: NO_HISTORY_IDS,
      historyCursor: undefined,
      addHistoryMessages: (messages) => {
        set((state) => {
          if (state.seenThrough === undefined) return state;
          const historyIds = new Set(state.historyIds);
          for (const message of messages) {
            if (isUnseenMessage(state, message)) historyIds.add(message.id);
          }
          const added = historyIds.size - state.historyIds.size;
          return added > 0 ? { count: state.count + added, historyIds } : state;
        });
      },
      clear: () => {
        set({ count: 0, historyIds: NO_HISTORY_IDS, historyCursor: undefined });
      },
    }));
    channels.set(channelId, store);
  }
  return store;
}
