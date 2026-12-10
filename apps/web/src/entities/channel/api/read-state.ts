import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useChannelMarkRead } from '@/shared/api';
import { applyChannelRead } from '../model/unread-cache';

/**
 * Sends a read mark (`POST /channels/:id/read`, UL-229) and writes the stored state into the
 * cached sidebar lists. When to call it is the `mark-read` feature's business (UL-231). A failed
 * mark is not retried: the next one carries a higher or equal seq, and the server keeps the
 * highest. The returned function is stable.
 */
export function useSendChannelRead(): (channelId: string, seq: string) => void {
  const queryClient = useQueryClient();
  const { mutate } = useChannelMarkRead({
    mutation: {
      onSuccess: (state) => {
        applyChannelRead(queryClient, state);
      },
    },
  });
  return useCallback(
    (channelId: string, seq: string) => {
      mutate({ channelId, data: { seq } });
    },
    [mutate],
  );
}
