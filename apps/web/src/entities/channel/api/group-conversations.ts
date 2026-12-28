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
  getSessionStamp,
  withinTime,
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

const CREATE_TIMEOUT_MS = 30_000;

/**
 * Creates a group conversation. The list is read again after a failure too: when the answer was lost,
 * the group may be there. Not awaited: the window need not wait for the list. An answer of an ended
 * session touches nothing.
 *
 * `always`: by default React Query holds a mutation back while the browser is offline and sends it
 * after the reconnect, when nobody waits for it any more.
 */
export function useCreateGroupConversation(slug: string) {
  const queryClient = useQueryClient();
  return useMutation({
    networkMode: 'always',
    mutationFn: async (input: CreateGroupConversationRequest) =>
      CreateGroupConversationResponseSchema.parse(
        await withinTime(CREATE_TIMEOUT_MS, (signal) =>
          channelCreateGroupConversation(slug, input, { signal }),
        ),
      ),
    onMutate: () => ({ session: getSessionStamp() }),
    onSettled: (_created, _error, _input, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      const queryKey = getChannelListGroupConversationsQueryKey(slug);
      // A list request still in flight started before the group existed. Invalidating alone
      // would attach to it, so drop it and fetch again.
      void queryClient.cancelQueries({ queryKey }).then(() => {
        if (sent.session === getSessionStamp()) void queryClient.invalidateQueries({ queryKey });
      });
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
