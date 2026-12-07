import type { QueryClient } from '@tanstack/react-query';
import type { MessageResponse } from '@app/contracts';
import { createStore, type StoreApi } from 'zustand';

interface NewMessagesState {
  count: number;
  latestSeq: bigint | undefined;
  isReadingHistory: boolean;
  historyIds: ReadonlySet<string>;
  addHistoryMessages: (messages: readonly MessageResponse[]) => void;
  clear: () => void;
}

const NO_HISTORY_IDS: ReadonlySet<string> = new Set();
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
      latestSeq: undefined,
      isReadingHistory: false,
      historyIds: NO_HISTORY_IDS,
      addHistoryMessages: (messages) => {
        set((state) => {
          const { latestSeq } = state;
          if (latestSeq === undefined) return state;
          const historyIds = new Set(state.historyIds);
          for (const message of messages) {
            if (BigInt(message.seq) > latestSeq) historyIds.add(message.id);
          }
          const added = historyIds.size - state.historyIds.size;
          return added > 0 ? { count: state.count + added, historyIds } : state;
        });
      },
      clear: () => {
        set({ count: 0, historyIds: NO_HISTORY_IDS });
      },
    }));
    channels.set(channelId, store);
  }
  return store;
}
