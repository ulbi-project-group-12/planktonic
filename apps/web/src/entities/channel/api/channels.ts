import { useQueryClient } from '@tanstack/react-query';
import {
  getChannelGetByIdQueryKey,
  getChannelListQueryKey,
  useChannelCreate,
  useChannelGetById,
  useChannelList,
} from '@/shared/api';

/** Generated query keys (UL-178), under the entity's names for cache work outside hooks. */
export const channelKeys = {
  list: getChannelListQueryKey,
  detail: getChannelGetByIdQueryKey,
};

export function useChannels(slug: string, key: string) {
  return useChannelList(slug, key);
}

export function useChannel(slug: string, channelId: string) {
  return useChannelGetById(slug, channelId);
}

/**
 * A created channel joins the project's list through invalidation (the create-project
 * convention): the next fetch returns it, so the sidebar updates without setQueryData juggling.
 * Callers pass { slug, key, data } to mutate — the generated mutation signature.
 */
export function useCreateChannel(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useChannelCreate({
    mutation: {
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: getChannelListQueryKey(slug, key) }),
    },
  });
}
