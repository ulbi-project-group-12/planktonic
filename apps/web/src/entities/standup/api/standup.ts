import { useQueryClient } from '@tanstack/react-query';
import {
  getStandupGetSettingsQueryKey,
  hasApiStatus,
  type StandupGetSettings200,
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
      onSuccess: async (saved) => {
        // A GET that started before the save would land afterwards with the older settings and
        // remount the form from them; cancelled first, it cannot overwrite the saved answer.
        await queryClient.cancelQueries({ queryKey });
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
