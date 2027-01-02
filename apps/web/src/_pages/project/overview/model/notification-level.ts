import { type Query, useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_NOTIFICATION_LEVEL, type NotificationLevel } from '@app/contracts';
import {
  assertNotedSession,
  getProjectNotificationLevelGetQueryKey,
  getSessionStamp,
  noteSessionStamp,
  type NotificationLevelResponse,
  projectNotificationLevelReset,
  projectNotificationLevelSet,
  useProjectNotificationLevelGet,
} from '@/shared/api';

/** GET …/projects/{key}/notification-level: the caller's own level of the project (UL-349). */
export function useProjectNotificationLevel(slug: string, key: string) {
  // Another tab or device may have changed it: ask again whenever this one gets focus back.
  const { isAwaited } = useIsChangingProjectLevel(slug, key);
  return useProjectNotificationLevelGet(slug, key, {
    query: { refetchOnWindowFocus: () => (isAwaited() ? false : 'always') },
  });
}

// With the url of the level: a catch-up does not read it again while a change is on its way
// (`isTaskBeingChanged`), and the change ends with a read.
const changeKey = (slug: string, key: string) =>
  ['project-notification-level', ...getProjectNotificationLevelGetQueryKey(slug, key)] as const;

/**
 * Whether a change of this project's level is on its way, whichever screen sent it. Another one
 * must wait for it: two overlapping changes would roll back to a level the server never stored.
 */
export function useIsChangingProjectLevel(slug: string, key: string) {
  const queryClient = useQueryClient();
  const mutationKey = changeKey(slug, key);
  return {
    changing: useIsMutating({ mutationKey }) > 0,
    /** The same, read at the moment of a click, before React has rendered it. */
    isChanging: () => queryClient.isMutating({ mutationKey }) > 0,
    /**
     * Whether the server has not answered a change yet. A read now may bring the level from before
     * it (UL-1127); the change ends with a read of its own, whatever becomes of it.
     */
    isAwaited: () =>
      queryClient.isMutating({
        mutationKey,
        predicate: ({ state }) =>
          (state.context as { isAnswered: boolean } | undefined)?.isAnswered !== true,
      }) > 0,
  };
}

/**
 * The cached level of a channel, unless it is the channel's own: that one no project changes. One
 * being loaded counts too: its answer may still carry the old level of the project.
 */
function isInheritedChannelLevel({ queryKey: [path], state }: Query): boolean {
  return (
    typeof path === 'string' &&
    /^\/api\/channels\/[^/]+\/notification-level$/.test(path) &&
    (state.fetchStatus === 'fetching' ||
      (state.data as NotificationLevelResponse | undefined)?.source !== 'CHANNEL')
  );
}

export interface ProjectLevelChange {
  /** `null` removes the level: the default applies again. */
  level: NotificationLevel | null;
}

/**
 * PUT of the level, or its DELETE, shown at once and taken back if the server refuses. An answer
 * that arrives after sign-out (or a sign-in as someone else) is the previous account's and touches
 * nothing. `onFailed` runs even when the control is gone by then.
 */
export function useSetProjectNotificationLevel(
  slug: string,
  key: string,
  onFailed: (error: unknown) => void,
) {
  const queryClient = useQueryClient();
  const queryKey = getProjectNotificationLevelGetQueryKey(slug, key);
  return useMutation({
    mutationKey: changeKey(slug, key),
    // Offline it fails at once and rolls back, instead of waiting, shown as saved, until a
    // reload loses it.
    networkMode: 'always',
    mutationFn: async (variables: ProjectLevelChange) => {
      assertNotedSession(variables);
      const { level } = variables;
      if (level === null) await projectNotificationLevelReset(slug, key);
      else await projectNotificationLevelSet(slug, key, { level });
    },
    onMutate: async (variables: ProjectLevelChange) => {
      const session = noteSessionStamp(variables);
      // A GET in flight would land after this and show the old level.
      await queryClient.cancelQueries({ queryKey });
      // Only one change runs at a time, so this is the level the server last confirmed.
      const previous = queryClient.getQueryData<NotificationLevelResponse>(queryKey);
      if (session === getSessionStamp()) {
        const { level } = variables;
        queryClient.setQueryData<NotificationLevelResponse>(
          queryKey,
          level === null
            ? { level: DEFAULT_NOTIFICATION_LEVEL, source: 'DEFAULT' }
            : { level, source: 'PROJECT' },
        );
      }
      return { session, previous, isAnswered: false };
    },
    onError: (error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      queryClient.setQueryData(queryKey, sent.previous);
      onFailed(error);
    },
    onSettled: async (_data, _error, _variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      // Before the read, which may be asked for anew from now on (`isTaskBeingChanged`).
      sent.isAnswered = true;
      await Promise.all([
        // The server has the last word: an answer can be lost after the write.
        queryClient.invalidateQueries({ queryKey }),
        // A channel that follows the project loads its level anew instead of showing the old one.
        queryClient.resetQueries({ predicate: isInheritedChannelLevel }),
      ]);
    },
  });
}
