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
import { leaveChannel } from '../model/leave-channel';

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
 * The channel roster for the `@` suggestions (UL-253), which pass a `staleTime`, so each new `@`
 * does not fetch it again.
 */
export function useChannelMembers(
  slug: string,
  channelId: string,
  enabled: boolean,
  staleTime = 0,
) {
  return useChannelListMembers(slug, channelId, undefined, { query: { enabled, staleTime } });
}

/**
 * For the members window only (UL-1106): with the blocked members when the viewer may remove them.
 * The `@` suggestions read the roster above, under a key of their own.
 */
export function useChannelMembersToManage(slug: string, channelId: string, enabled: boolean) {
  return useChannelListMembers(
    slug,
    channelId,
    { includeBlocked: 'true' },
    { query: { enabled, staleTime: 0 } },
  );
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
 * Leaves a PRIVATE channel (UL-463) or a group conversation (UL-475). `onLeft` runs once it is
 * certain that the person is out (`leaveChannel`); every other outcome is an error. It runs from the
 * request itself, not from the per-call callbacks of `mutate`, so also when the page unmounted
 * first: `channel:removed` can arrive before the POST answer and turn the open channel into its "not
 * found" state. It does not run for an answer that comes after the session has ended. The cache
 * tidy-up is not awaited.
 */
export function useLeaveChannel({ onLeft }: { onLeft?: () => void } = {}) {
  const queryClient = useQueryClient();
  return useChannelLeave({
    mutation: {
      mutationFn: ({ slug, channelId }) =>
        leaveChannel(queryClient, slug, channelId, () => {
          void applyChannelRemoved(queryClient, { channelIds: [channelId] });
          onLeft?.();
        }),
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
