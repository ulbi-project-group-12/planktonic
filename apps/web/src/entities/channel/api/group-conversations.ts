import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type CreateGroupConversationRequest,
  CreateGroupConversationResponseSchema,
  type DirectMessagePeer,
  ListGroupConversationsResponseSchema,
} from '@app/contracts';
import {
  channelCreateGroupConversation,
  channelListGroupConversations,
  getChannelListGroupConversationsQueryKey,
} from '@/shared/api';

export function useGroupConversations(slug: string, enabled = true) {
  return useQuery({
    queryKey: getChannelListGroupConversationsQueryKey(slug),
    enabled,
    queryFn: async ({ signal }) =>
      ListGroupConversationsResponseSchema.parse(
        await channelListGroupConversations(slug, { signal }),
      ),
  });
}

export function useCreateGroupConversation(slug: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateGroupConversationRequest) =>
      CreateGroupConversationResponseSchema.parse(
        await channelCreateGroupConversation(slug, input),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: getChannelListGroupConversationsQueryKey(slug) }),
  });
}

export function groupConversationTitle(
  participants: readonly DirectMessagePeer[] | undefined,
  fallback: string,
): string {
  const title = participants?.map(({ name }) => name).join(', ') ?? '';
  return title.length > 0 ? title : fallback;
}
