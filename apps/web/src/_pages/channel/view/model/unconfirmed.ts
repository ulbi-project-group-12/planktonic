import { focusManager, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  getChannelGetByIdQueryKey,
  type Unconfirmed,
  useUnconfirmed as useUnconfirmedQueries,
} from '@/shared/api';
import { FEED_RECOVERY_INTERVAL_MS } from './messages';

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

/**
 * A hidden thread has no poll, as the feed has, and a window over it covers Retry: without this the
 * text typed there would wait until the next reconnect (UL-1128). A read under way goes on, as with
 * a poll: a long thread can take more than a minute. None hangs for ever, each request has a limit.
 */
export function useRecoverHidden(isHidden: boolean, unconfirmed: Unconfirmed): void {
  const latestRef = useRef(unconfirmed);
  useEffect(() => {
    latestRef.current = unconfirmed;
  });
  useEffect(() => {
    if (!isHidden) return undefined;
    const interval = setInterval(() => {
      const { isReading, retry } = latestRef.current;
      if (focusManager.isFocused() && !isReading) retry();
    }, FEED_RECOVERY_INTERVAL_MS);
    return () => {
      clearInterval(interval);
    };
  }, [isHidden]);
}
