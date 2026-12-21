import { useQueryClient } from '@tanstack/react-query';
import {
  getNotificationLevelGetQueryKey,
  getSessionGeneration,
  type NotificationLevelResponse,
  useNotificationLevelGet,
  useNotificationLevelSet,
} from '@/shared/api';

/** GET /api/channels/{channelId}/notification-level: the caller's own level (UL-348). */
export function useChannelNotificationLevel(channelId: string) {
  // Another tab or device may have changed it: ask again whenever this one gets focus back.
  return useNotificationLevelGet(channelId, { query: { refetchOnWindowFocus: 'always' } });
}

/**
 * PUT of the level, shown at once and taken back if the server refuses. An answer that arrives
 * after sign-out (or a sign-in as someone else) is the previous account's and touches nothing.
 * `onFailed` runs even when the menu is gone by then (another channel was opened).
 */
export function useSetChannelNotificationLevel(
  channelId: string,
  onFailed: (error: unknown) => void,
) {
  const queryClient = useQueryClient();
  const queryKey = getNotificationLevelGetQueryKey(channelId);
  return useNotificationLevelSet({
    mutation: {
      // Offline it fails at once and rolls back, instead of waiting, shown as saved, until a
      // reload loses it.
      networkMode: 'always',
      onMutate: async ({ data }) => {
        const generation = getSessionGeneration();
        // A GET in flight would land after this and show the old level.
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData<NotificationLevelResponse>(queryKey);
        if (generation === getSessionGeneration()) {
          queryClient.setQueryData<NotificationLevelResponse>(queryKey, data);
        }
        return { generation, previous };
      },
      onError: (error, _variables, sent) => {
        if (sent?.generation !== getSessionGeneration()) return;
        queryClient.setQueryData(queryKey, sent.previous);
        onFailed(error);
      },
      onSettled: async (_data, _error, _variables, sent) => {
        if (sent?.generation !== getSessionGeneration()) return;
        // The server has the last word: an answer can be lost after the write.
        await queryClient.invalidateQueries({ queryKey });
      },
    },
  });
}
