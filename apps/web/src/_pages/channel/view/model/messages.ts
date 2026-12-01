import { useQueryClient } from '@tanstack/react-query';
import { mergeMessages } from '@app/contracts';
import {
  getMessagesListQueryKey,
  type MessagesList200,
  useMessagesCreate,
  useMessagesList,
} from '@/shared/api';

/** The simple channel page of UL-183 shows the newest fifty messages. */
export const CHANNEL_MESSAGES_LIMIT = 50;

const historyParams = { limit: String(CHANNEL_MESSAGES_LIMIT) } as const;

export function useChannelMessages(channelId: string) {
  return useMessagesList(channelId, historyParams);
}

/**
 * Sends one message and inserts the canonical 201 answer into the newest-page cache. The query is
 * invalidated as well: the optimistic-looking cache write makes the answer visible at once, while
 * the refetch reconciles it with anything another member posted meanwhile (live delivery is UL-185).
 */
export function useSendMessage(channelId: string) {
  const queryClient = useQueryClient();
  return useMessagesCreate({
    mutation: {
      onSuccess: (message) => {
        const queryKey = getMessagesListQueryKey(channelId, historyParams);
        queryClient.setQueryData<MessagesList200>(queryKey, (page) => {
          if (!page) return page;
          const merged = mergeMessages(page.messages, [message]);
          return {
            ...page,
            messages: merged.slice(-CHANNEL_MESSAGES_LIMIT),
            hasMore: page.hasMore || merged.length > CHANNEL_MESSAGES_LIMIT,
          };
        });
        // Before the first page arrives an invalidation would join that in-flight request, which
        // may have read the channel before this send committed: cancel it so the refetch starts now.
        void queryClient
          .cancelQueries({ queryKey })
          .then(() => queryClient.invalidateQueries({ queryKey }));
      },
    },
  });
}
