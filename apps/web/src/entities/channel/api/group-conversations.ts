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
    onSuccess: async () => {
      const queryKey = getChannelListGroupConversationsQueryKey(slug);
      // A list request still in flight started before the group existed. Invalidating alone
      // would attach to it, so drop it and fetch again.
      await queryClient.cancelQueries({ queryKey });
      await queryClient.invalidateQueries({ queryKey });
    },
  });
}

export function groupConversationTitle(
  participants: readonly DirectMessagePeer[] | undefined,
  fallback: string,
): string {
  const title = participants?.map(({ name }) => name).join(', ') ?? '';
  return title.length > 0 ? title : fallback;
}
