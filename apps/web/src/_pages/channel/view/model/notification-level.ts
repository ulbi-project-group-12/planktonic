import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  assertNotedSession,
  getNotificationLevelGetQueryKey,
  getSessionStamp,
  noteSessionStamp,
  type NotificationLevelResponse,
  notificationLevelSet,
  type SetNotificationLevelRequest,
  useNotificationLevelGet,
} from '@/shared/api';

/** GET /api/channels/{channelId}/notification-level: the caller's own level (UL-348). */
export function useChannelNotificationLevel(channelId: string) {
  // Another tab or device may have changed it: ask again whenever this one gets focus back.
  return useNotificationLevelGet(channelId, { query: { refetchOnWindowFocus: 'always' } });
}

/** Names the channel's change in the mutation cache, which outlives the menu. */
const changeKey = (channelId: string) => ['notification-level', channelId] as const;

/**
 * Whether a change of this channel's level is on its way. Another one must wait for it: two
 * overlapping changes would roll back to a level the server never stored.
 */
export function useIsChangingNotificationLevel(channelId: string) {
  const queryClient = useQueryClient();
  const mutationKey = changeKey(channelId);
  return {
    changing: useIsMutating({ mutationKey }) > 0,
    /** The same, read at the moment of a click, before React has rendered it. */
    isChanging: () => queryClient.isMutating({ mutationKey }) > 0,
  };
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
  return useMutation({
    mutationKey: changeKey(channelId),
    // Offline it fails at once and rolls back, instead of waiting, shown as saved, until a
    // reload loses it.
    networkMode: 'always',
    mutationFn: (variables: SetNotificationLevelRequest) => {
      assertNotedSession(variables);
      return notificationLevelSet(channelId, variables);
    },
    onMutate: async (variables: SetNotificationLevelRequest) => {
      const session = noteSessionStamp(variables);
      // A GET in flight would land after this and show the old level.
      await queryClient.cancelQueries({ queryKey });
      // Only one change runs at a time, so this is the level the server last confirmed.
      const previous = queryClient.getQueryData<NotificationLevelResponse>(queryKey);
      if (session === getSessionStamp()) {
        queryClient.setQueryData<NotificationLevelResponse>(queryKey, variables);
      }
      return { session, previous };
    },
    onError: (error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      queryClient.setQueryData(queryKey, sent.previous);
      onFailed(error);
    },
    onSettled: async (_data, _error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      // The server has the last word: an answer can be lost after the write.
      await queryClient.invalidateQueries({ queryKey });
    },
  });
}
