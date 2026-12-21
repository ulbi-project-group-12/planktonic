import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import {
  getSessionStamp,
  getStandupGetSettingsQueryKey,
  getStandupListRunsQueryKey,
  hasApiStatus,
  type StandupGetSettings200,
  standupListRuns,
  useStandupGetRun,
  useStandupGetSettings,
  useStandupUpdateSettings,
} from '@/shared/api';

/** Generated query keys (UL-370), under the entity's names for cache work outside hooks. */
export const standupKeys = {
  settings: getStandupGetSettingsQueryKey,
};

/** The standup settings of a project and whether the caller may change them. */
export function useStandupSettings(slug: string, key: string) {
  return useStandupGetSettings(slug, key, { query: { refetchOnMount: 'always' } });
}

/**
 * Saves the whole configuration. The answer is the saved state, so it replaces the cache at once;
 * a 403 or 404 means the role or the project changed since the page loaded, so the settings are
 * fetched again and the page stops offering the form.
 */
export function useUpdateStandupSettings(slug: string, key: string) {
  const queryClient = useQueryClient();
  const queryKey = standupKeys.settings(slug, key);
  return useStandupUpdateSettings({
    mutation: {
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (saved, _variables, sent) => {
        // Before the cancel too: it would stop the next person's first load.
        if (sent.session !== getSessionStamp()) return;
        // A GET that started before the save would land afterwards with the older settings and
        // remount the form from them; cancelled first, it cannot overwrite the saved answer.
        await queryClient.cancelQueries({ queryKey });
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData<StandupGetSettings200>(queryKey, saved);
      },
      onError: async (error) => {
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) {
          await queryClient.invalidateQueries({ queryKey });
        }
      },
    },
  });
}

/** Days of the history one request asks for (the api's maximum is 30). */
export const STANDUP_HISTORY_PAGE_SIZE = 20;

/**
 * The standup history of a project, newest day first (UL-375). Pages go back in time through the
 * `nextBefore` cursor of the page before.
 */
export function useStandupHistory(slug: string, key: string) {
  return useInfiniteQuery({
    queryKey: [...getStandupListRunsQueryKey(slug, key), 'infinite'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      standupListRuns(
        slug,
        key,
        {
          limit: String(STANDUP_HISTORY_PAGE_SIZE),
          ...(pageParam === undefined ? {} : { before: pageParam }),
        },
        { signal },
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    refetchOnMount: 'always',
  });
}

/** One standup day of a project: its questions and, if the caller may read it, its thread. */
export function useStandupRun(slug: string, key: string, localDate: string) {
  return useStandupGetRun(slug, key, localDate);
}
