import { useQueryClient } from '@tanstack/react-query';
import type { ChannelDetailsResponse, ChannelResponse } from '@app/contracts';
import {
  getChannelGetByIdQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
  getChannelListMembersQueryKey,
  hasApiStatus,
  useChannelCreate,
  useChannelGetById,
  useChannelLeave,
  useChannelList,
  useChannelListDirectMessages,
  useChannelListMembers,
  useChannelOpenDirectMessage,
  useChannelRemoveMember,
  useChannelUpdate,
  useChannelUpdateMemberRole,
} from '@/shared/api';
import { applyChannelRemoved } from '../model/access-events';

/** Generated query keys (UL-178), under the entity's names for cache work outside hooks. */
export const channelKeys = {
  list: getChannelListQueryKey,
  detail: getChannelGetByIdQueryKey,
};

export function useChannels(slug: string, key: string) {
  return useChannelList(slug, key);
}

export function useDirectMessages(slug: string) {
  return useChannelListDirectMessages(slug);
}

export function useOpenDirectMessage(slug: string) {
  const queryClient = useQueryClient();
  return useChannelOpenDirectMessage({
    mutation: {
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: getChannelListDirectMessagesQueryKey(slug),
        });
      },
    },
  });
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

/**
 * PATCH a channel (UL-180). On success the saved channel is merged into the detail cache and into
 * every loaded project channel list of this workspace, so the page header and the sidebar update
 * at once. A background refetch reconciles the cache with the server. 403/404 drop stale rights
 * or channel data.
 */
export function useUpdateChannel(slug: string, channelId: string) {
  const queryClient = useQueryClient();
  const isChannelListKey = (query: { queryKey: readonly unknown[] }) => {
    const [first] = query.queryKey;
    return (
      typeof first === 'string' &&
      first.startsWith(`/api/workspaces/${slug}/projects/`) &&
      /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/channels$/.test(first)
    );
  };

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: channelKeys.detail(slug, channelId) }),
      queryClient.invalidateQueries({ predicate: isChannelListKey }),
    ]);

  return useChannelUpdate({
    mutation: {
      onSuccess: (saved) => {
        queryClient.setQueryData<ChannelDetailsResponse>(
          channelKeys.detail(slug, channelId),
          (cached) => {
            if (!cached) return cached;
            return {
              ...cached,
              name: saved.name,
              description: saved.description,
              archivedAt: saved.archivedAt,
              canManageChannel: saved.archivedAt ? false : cached.canManageChannel,
            };
          },
        );

        queryClient.setQueriesData<ChannelResponse[]>({ predicate: isChannelListKey }, (cached) =>
          cached?.map((channel) =>
            channel.id === channelId
              ? {
                  ...channel,
                  name: saved.name,
                  description: saved.description,
                  archivedAt: saved.archivedAt,
                }
              : channel,
          ),
        );

        void refresh();
      },
      onError: async (error) => {
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) await refresh();
      },
    },
  });
}

/**
 * The channel roster. Fresh on every read by default (the members window); the `@` suggestions
 * (UL-253) pass a longer `staleTime`, so each new `@` does not fetch it again.
 */
export function useChannelMembers(
  slug: string,
  channelId: string,
  enabled: boolean,
  staleTime = 0,
) {
  return useChannelListMembers(slug, channelId, { query: { enabled, staleTime } });
}

export function useUpdateChannelMemberRole(slug: string, channelId: string) {
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: getChannelListMembersQueryKey(slug, channelId) }),
      queryClient.invalidateQueries({ queryKey: channelKeys.detail(slug, channelId) }),
    ]);

  return useChannelUpdateMemberRole({
    mutation: {
      onSuccess: refresh,
      onError: (error) =>
        [403, 404, 409].some((status) => hasApiStatus(error, status)) ? refresh() : undefined,
    },
  });
}

/**
 * Leaves a PRIVATE channel (UL-463) or a group conversation (UL-475). A 404 means the caller is
 * no longer in it (removed, or left in another tab), which is the outcome they asked for: it
 * counts as left. `onLeft` runs from the mutation's own callbacks, not the per-call ones of
 * `mutate`, so it still runs when the page unmounted first: `channel:removed` can arrive before
 * the POST answer and turn the open channel into its "not found" state. The cache tidy-up is not
 * awaited.
 */
export function useLeaveChannel({ onLeft }: { onLeft?: () => void } = {}) {
  const queryClient = useQueryClient();
  const left = (channelId: string) => {
    void applyChannelRemoved(queryClient, { channelIds: [channelId] });
    onLeft?.();
  };
  return useChannelLeave({
    mutation: {
      onSuccess: (_, { channelId }) => {
        left(channelId);
      },
      onError: (error, { channelId }) => {
        if (hasApiStatus(error, 404)) left(channelId);
      },
    },
  });
}

export function useRemoveChannelMember(slug: string, channelId: string) {
  const queryClient = useQueryClient();
  const refetchRoster = () =>
    queryClient.invalidateQueries({ queryKey: getChannelListMembersQueryKey(slug, channelId) });
  return useChannelRemoveMember({
    mutation: {
      onSuccess: refetchRoster,
      // 404: the member is already gone (or the caller lost the channel) — the roster is stale.
      onError: (error) => (hasApiStatus(error, 404) ? refetchRoster() : undefined),
    },
  });
}
