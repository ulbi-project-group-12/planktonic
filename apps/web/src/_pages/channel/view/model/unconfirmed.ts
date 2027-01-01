import type { QueryKey } from '@tanstack/react-query';
import {
  getChannelGetByIdQueryKey,
  type Unconfirmed,
  useUnconfirmed as useUnconfirmedQueries,
} from '@/shared/api';

export type { Unconfirmed };

/**
 * The channel itself or, with `partKey`, its feed or one of its threads (UL-1120). A part waits for
 * the channel too: what is known of it says what may be done there.
 */
export function useUnconfirmed(
  workspaceSlug: string,
  channelId: string,
  partKey?: QueryKey,
): Unconfirmed {
  const channelKey = getChannelGetByIdQueryKey(workspaceSlug, channelId);
  return useUnconfirmedQueries(partKey ? [channelKey, partKey] : [channelKey]);
}
