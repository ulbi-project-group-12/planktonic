import { useMemo, useSyncExternalStore } from 'react';
import { hashKey, type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { threadQueryKey } from './thread';

/** Follows the reads of a query from now on: the one on its way was asked before. */
function followLaterReads(queryClient: QueryClient, queryKey: QueryKey) {
  const cache = queryClient.getQueryCache();
  const hash = hashKey(queryKey);
  const older = cache.get(hash)?.promise;
  let answered = false;
  return {
    subscribe: (onChange: () => void) =>
      cache.subscribe((event) => {
        if (answered || event.type !== 'updated' || event.query.queryHash !== hash) return;
        // A live event or an edit written into the cache is no answer.
        if (event.action.type !== 'success' || event.action.manual) return;
        if (event.query.promise === older) return;
        answered = true;
        onChange();
      }),
    isAnswered: () => answered,
  };
}

/**
 * Whether the thread has been read successfully by a request sent after `targetId` was set. Only
 * then does a reply that is not there mean that there is none: the cache can be older than the link.
 * `reads` is another object for every target.
 */
export function useReadSince(channelId: string, rootId: string, targetId: string | null) {
  const queryClient = useQueryClient();
  const reads = useMemo(
    () => ({ targetId, ...followLaterReads(queryClient, threadQueryKey(channelId, rootId)) }),
    [queryClient, channelId, rootId, targetId],
  );
  const isAnswered = useSyncExternalStore(reads.subscribe, reads.isAnswered, () => false);
  return { reads, isAnswered };
}
