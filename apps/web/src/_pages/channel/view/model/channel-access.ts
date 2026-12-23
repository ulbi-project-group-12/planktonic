import { useMemo, useSyncExternalStore } from 'react';
import {
  hashKey,
  notifyManager,
  type Query,
  type QueryClient,
  useQueryClient,
} from '@tanstack/react-query';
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

/** Follows the reads of one channel and keeps what they were refused. */
function createRefusalStore(queryClient: QueryClient, channelId: string) {
  const isRead = readsOf(channelId);
  const live = messagesQueryKey(channelId);
  const liveHash = hashKey(live);
  const [lookup] = linkedMessagesKey(channelId);
  const cache = queryClient.getQueryCache();
  const refusals = knownRefusals(queryClient, channelId);

  const subscribe = (onChange: () => void) => {
    // One that came before the subscription.
    for (const [hash, refusal] of knownRefusals(queryClient, channelId)) {
      if (!refusals.has(hash)) refusals.set(hash, refusal);
    }
    return cache.subscribe((event) => {
      const query = event.query as Query;
      if (!isRead(query)) return;
      if (event.type === 'removed') {
        const refusal = refusals.get(query.queryHash);
        if (refusal) refusal.byAny = true;
        return;
      }
      if (event.type !== 'updated') return;
      const { action } = event;
      if (action.type === 'error' && isChannelRefusal(action.error)) {
        const sent = cache.findAll({ predicate: isRead, fetchStatus: 'fetching' });
        refusals.set(query.queryHash, {
          byAny: query.queryKey[0] === lookup,
          older: new Map(sent.map((other) => [other.queryHash, other.promise])),
        });
        notifyManager.schedule(onChange);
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
        notifyManager.schedule(onChange);
      }
    });
  };
  return { subscribe, isRefused: () => refusals.size > 0 };
}

/**
 * Whether the api refuses the channel's messages, whichever read has found that out. A refusal of
 * the live feed or a window holds until that read succeeds again, one of a link's lookup until any
 * read does. Only a request sent after the refusal counts: an older answer proves nothing, and
 * neither does a live event or an edit written into the cache.
 */
export function useChannelRefused(channelId: string): boolean {
  const queryClient = useQueryClient();
  const store = useMemo(() => createRefusalStore(queryClient, channelId), [queryClient, channelId]);
  // An external store like the queries themselves: React shows a refusal and its reason together.
  return useSyncExternalStore(store.subscribe, store.isRefused, () => false);
}
