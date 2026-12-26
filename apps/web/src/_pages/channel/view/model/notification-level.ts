import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { NotificationLevel } from '@app/contracts';
import {
  assertNotedSession,
  getNotificationLevelGetQueryKey,
  getSessionStamp,
  noteSessionStamp,
  notificationLevelReset,
  type NotificationLevelResponse,
  notificationLevelSet,
  useNotificationLevelGet,
} from '@/shared/api';

/**
 * GET /api/channels/{channelId}/notification-level: the level that applies to the caller in the
 * channel (UL-348), and whether it is the channel's own or its project's (UL-349).
 */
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

export interface NotificationLevelChange {
  /** `null` removes the channel's own level: it follows its project again. */
  level: NotificationLevel | null;
}

/**
 * PUT of the level, shown at once and taken back if the server refuses, or its DELETE, shown when
 * the server has said which level applies instead. An answer that arrives after sign-out (or a
 * sign-in as someone else) is the previous account's and touches nothing. `onFailed` runs even when the menu is gone by then (another channel was opened).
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
    mutationFn: async (variables: NotificationLevelChange) => {
      assertNotedSession(variables);
      const { level } = variables;
      if (level === null) await notificationLevelReset(channelId);
      else await notificationLevelSet(channelId, { level });
    },
    onMutate: async (variables: NotificationLevelChange) => {
      const session = noteSessionStamp(variables);
      // A GET in flight would land after this and show the old level.
      await queryClient.cancelQueries({ queryKey });
      // Only one change runs at a time, so this is the level the server last confirmed.
      const previous = queryClient.getQueryData<NotificationLevelResponse>(queryKey);
      const { level } = variables;
      if (level !== null && session === getSessionStamp()) {
        queryClient.setQueryData<NotificationLevelResponse>(queryKey, { level, source: 'CHANNEL' });
      }
      return { session, previous };
    },
    onError: (error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      queryClient.setQueryData(queryKey, sent.previous);
      onFailed(error);
    },
    onSettled: async (_data, error, { level }, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      // The server has the last word: an answer can be lost after the write.
      await queryClient.invalidateQueries({ queryKey });
      if (error || level !== null || sent.session !== getSessionStamp()) return;
      // Removed, but the level that applies now did not come: the old one must not stay on screen.
      if (queryClient.getQueryState(queryKey)?.isInvalidated) {
        await queryClient.resetQueries({ queryKey });
      }
    },
  });
}
