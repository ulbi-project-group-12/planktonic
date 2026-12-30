import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import type { ListChannelsResponse } from '@app/contracts';

/**
 * The name of a project channel as the lists of its workspace have it now; `undefined` when none
 * does. Asks nothing: what the reader has lost leaves the lists, and with them this name.
 */
export function useListedChannelName(workspaceSlug: string, channelId: string): string | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const find = () => {
    const prefix = `/api/workspaces/${workspaceSlug}/projects/`;
    const lists = queryClient.getQueriesData<ListChannelsResponse>({
      predicate: ({ queryKey: [key] }) =>
        typeof key === 'string' &&
        key.startsWith(prefix) &&
        /^[^/]+\/channels$/.test(key.slice(prefix.length)),
    });
    return lists.flatMap(([, channels]) => channels ?? []).find(({ id }) => id === channelId)?.name;
  };
  return useSyncExternalStore(subscribe, find, () => undefined);
}
