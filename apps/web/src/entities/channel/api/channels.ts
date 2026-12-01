import { useQueryClient } from '@tanstack/react-query';
import {
  getChannelGetByIdQueryKey,
  getChannelListQueryKey,
  getChannelListMembersQueryKey,
  useChannelCreate,
  useChannelGetById,
  useChannelList,
  useChannelListMembers,
  useChannelRemoveMember,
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

export function useChannelMembers(slug: string, channelId: string, enabled: boolean) {
  return useChannelListMembers(slug, channelId, { query: { enabled } });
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

export function useRemoveChannelMember(slug: string, channelId: string) {
  const queryClient = useQueryClient();
  return useChannelRemoveMember({
    mutation: {
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: getChannelListMembersQueryKey(slug, channelId) }),
    },
  });
}
