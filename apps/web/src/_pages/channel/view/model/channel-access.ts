import { useSyncExternalStore } from 'react';
import {
  hashKey,
  notifyManager,
  type Query,
  type QueryClient,
  useQueryClient,
} from '@tanstack/react-query';
import { onChannelsLost } from '@/entities/channel';
import { getApiErrorCode, isAccessRefusal } from '@/shared/api';
import { linkedMessagesKey } from './linked-message';
import { messagesQueryKey } from './messages';
import { unreadWindowsKey } from './unread-window';

/** Tells the reads of the channel's messages: the live feed, its windows, the lookup of a link. */
function readsOf(channelId: string): (query: Query) => boolean {
  const live = hashKey(messagesQueryKey(channelId));
  const prefixes = [unreadWindowsKey(channelId), linkedMessagesKey(channelId)];
  return ({ queryKey, queryHash }) =>
    queryHash === live ||
    prefixes.some((prefix) => prefix.every((part, index) => queryKey[index] === part));
}

/** The api refused the channel. A message that is not in it (`message.not_found`) is an answer. */
export function isChannelRefusal(error: unknown): boolean {
  return isAccessRefusal(error) && getApiErrorCode(error)?.code !== 'message.not_found';
}

/** Stands for the read that was refused when the server says that the reader was removed. */
const REMOVED = 'channel:removed';

/** A read that was refused, and the requests on their way at that moment, each by its promise. */
interface Refusal {
  /** Any later success ends it: the refused read itself is not sent again, or is gone. */
  byAny: boolean;
  older: Map<string, unknown>;
}

/** The refusals the cache still holds from an earlier visit, by the hash of the refused read. */
function knownRefusals(queryClient: QueryClient, channelId: string): Map<string, Refusal> {
  const refused = queryClient
    .getQueryCache()
    .findAll({ predicate: readsOf(channelId) })
    .filter(({ state }) => isChannelRefusal(state.error));
  return new Map(refused.map(({ queryHash }) => [queryHash, { byAny: false, older: new Map() }]));
}

/**
 * Follows the reads of one channel and keeps what they were refused, also while nobody has the
 * channel open: its cached rows wait there for the next visit.
 */
function createRefusalStore(queryClient: QueryClient, channelId: string) {
  const isRead = readsOf(channelId);
  const live = messagesQueryKey(channelId);
  const liveHash = hashKey(live);
  const lookups = linkedMessagesKey(channelId);
  const [lookup] = lookups;
  const cache = queryClient.getQueryCache();
  const refusals = new Map<string, Refusal>();
  /** Takes over what the cache tells of the time when nobody followed it. */
  const catchUp = () => {
    for (const [hash, refusal] of knownRefusals(queryClient, channelId)) {
      if (!refusals.has(hash)) refusals.set(hash, refusal);
    }
  };
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;

  /** One look at the cache is enough again once there is nobody to tell and nothing to keep. */
  const settle = () => {
    if (listeners.size > 0 || refusals.size > 0) return;
    stop?.();
    stop = undefined;
  };
  const tell = () => {
    notifyManager.schedule(() => {
      for (const listener of listeners) listener();
    });
    settle();
  };
  /** A refusal known from now on: the requests on their way are from before it. */
  const refuse = (hash: string, byAny: boolean) => {
    const sent = cache.findAll({ predicate: isRead, fetchStatus: 'fetching' });
    const older = new Map(sent.map((other) => [other.queryHash, other.promise]));
    refusals.set(hash, { byAny, older });
    tell();
  };
  const followLoss = () =>
    onChannelsLost(queryClient, (ids) => {
      if (!ids.includes(channelId.toLowerCase())) return;
      refuse(REMOVED, true);
      // Its answer would be new to the reader: a page of the channel read before the removal.
      void queryClient.cancelQueries({ queryKey: lookups });
    });
  const followReads = () =>
    cache.subscribe((event) => {
      const query = event.query as Query;
      if (!isRead(query)) return;
      if (event.type === 'removed') {
        const refusal = refusals.get(query.queryHash);
        if (refusal) refusal.byAny = true;
        // With the last rows nothing is left to hide: the end of a session, a long absence.
        const holdsRows = cache
          .findAll({ predicate: isRead })
          .some(({ queryKey }) => queryKey[0] !== lookup);
        if (refusals.size > 0 && !holdsRows) {
          refusals.clear();
          tell();
        }
        return;
      }
      if (event.type !== 'updated') return;
      const { action } = event;
      if (action.type === 'error' && isChannelRefusal(action.error)) {
        refuse(query.queryHash, query.queryKey[0] === lookup);
      } else if (action.type === 'success' && refusals.size > 0) {
        if (action.manual) {
          // Whoever writes into a refused feed (a save that went through) may well read it again.
          if (query.queryHash === liveHash) {
            notifyManager.schedule(() => {
              void queryClient.invalidateQueries({ queryKey: live, exact: true });
            });
          }
          return;
        }
        for (const [hash, { byAny, older }] of refusals) {
          const ends = byAny || hash === query.queryHash;
          if (ends && older.get(query.queryHash) !== query.promise) refusals.delete(hash);
        }
        tell();
      }
    });
  const follow = () => {
    catchUp();
    if (stop) return;
    const stops = [followReads(), followLoss()];
    stop = () => {
      for (const end of stops) end();
    };
  };
  return {
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      follow();
      return () => {
        listeners.delete(onChange);
        settle();
      };
    },
    isRefused: () => {
      if (!stop) catchUp();
      return refusals.size > 0;
    },
  };
}

const stores = new WeakMap<QueryClient, Map<string, ReturnType<typeof createRefusalStore>>>();

/** The one store of a channel: a refusal outlives the visit that found it out. */
function getRefusalStore(queryClient: QueryClient, channelId: string) {
  const channels =
    stores.get(queryClient) ?? new Map<string, ReturnType<typeof createRefusalStore>>();
  stores.set(queryClient, channels);
  const store = channels.get(channelId) ?? createRefusalStore(queryClient, channelId);
  channels.set(channelId, store);
  return store;
}

/**
 * Whether the api refuses the channel's messages, whichever read has found that out, or the event
 * that the reader was removed from the channel, which any later read ends. A refusal of
 * the live feed or a window holds until that read succeeds again, one of a link's lookup until any
 * read does. Only a request sent after the refusal counts: an older answer proves nothing, and
 * neither does a live event or an edit written into the cache. Leaving the channel ends no refusal:
 * its rows stay cached, and the next visit would show them until the api has answered, or for good
 * without a connection. It goes with those rows, at the latest with the session.
 */
export function useChannelRefused(channelId: string): boolean {
  const store = getRefusalStore(useQueryClient(), channelId);
  // An external store like the queries themselves: React shows a refusal and its reason together.
  return useSyncExternalStore(store.subscribe, store.isRefused, () => false);
}
