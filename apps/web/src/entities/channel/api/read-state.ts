import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useChannelMarkRead } from '@/shared/api';
import { applyChannelRead, registerOpenChannel } from '../model/unread-cache';

/**
 * Marks the open channel read up to `latestSeq`, the newest message the feed shows (UL-229). The
 * simple rule for now: having the channel open is reading it; UL-231 adds the visibility and focus
 * conditions. A mark goes out only when the seq grows, so re-renders and older pages send nothing.
 * A failed mark is not retried: the next message, or the next visit, sends a newer one, and the
 * server keeps the highest. While mounted, the channel counts as open: its new messages do not
 * raise the sidebar counter (UL-230).
 */
export function useMarkChannelRead(channelId: string, latestSeq: string | undefined): void {
  const queryClient = useQueryClient();
  const { mutate } = useChannelMarkRead({
    mutation: {
      onSuccess: (state) => {
        applyChannelRead(queryClient, state);
      },
    },
  });
  const sentRef = useRef<{ channelId: string; seq: bigint } | undefined>(undefined);

  useEffect(() => registerOpenChannel(channelId), [channelId]);

  useEffect(() => {
    if (latestSeq === undefined) return;
    const seq = BigInt(latestSeq);
    const previous = sentRef.current;
    if (previous?.channelId === channelId && previous.seq >= seq) return;
    sentRef.current = { channelId, seq };
    mutate({ channelId, data: { seq: latestSeq } });
  }, [channelId, latestSeq, mutate]);
}
