import { type QueryKey, useIsFetching, useQueryClient } from '@tanstack/react-query';
import { getChannelGetByIdQueryKey, useUnconfirmedState } from '@/shared/api';

/** What a part of the page shows in place of data that no read has confirmed since a reconnect. */
export interface Unconfirmed {
  /** The data is off the screen, and nothing is sent to the place it is of. */
  isHidden: boolean;
  /** A read has failed since, and none has succeeded. */
  isFailed: boolean;
  isReading: boolean;
  retry: () => void;
}

/**
 * The channel itself or, with `partKey`, its feed or one of its threads (UL-1120). A part waits for
 * the channel too: what is known of it says what may be done there.
 */
export function useUnconfirmed(
  workspaceSlug: string,
  channelId: string,
  partKey?: QueryKey,
): Unconfirmed {
  const queryClient = useQueryClient();
  const channelKey = getChannelGetByIdQueryKey(workspaceSlug, channelId);
  const key = partKey ?? channelKey;
  const channel = useUnconfirmedState(channelKey);
  const part = useUnconfirmedState(key);
  const isChannelRead = useIsFetching({ queryKey: channelKey, exact: true }) > 0;
  const isPartRead = useIsFetching({ queryKey: key, exact: true }) > 0;
  return {
    isHidden: channel !== null || part !== null,
    isFailed: channel === 'failed' || part === 'failed',
    isReading: (channel !== null && isChannelRead) || (part !== null && isPartRead),
    retry: () => {
      // It cancels the read under way, so there is never more than one.
      if (channel !== null) void queryClient.refetchQueries({ queryKey: channelKey, exact: true });
      if (part !== null && partKey !== undefined)
        void queryClient.refetchQueries({ queryKey: partKey, exact: true });
    },
  };
}
