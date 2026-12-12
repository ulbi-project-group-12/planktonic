import { useQueryClient } from '@tanstack/react-query';
import {
  getTaskLinkedMessagesListQueryKey,
  useTaskLinkedMessagesLink,
  useTaskLinkedMessagesList,
  useTaskLinkedMessagesUnlink,
} from '@/shared/api';

/** The messages linked to a task that the reader may read (UL-287). */
export function useLinkedMessages(slug: string, key: string, taskKey: string) {
  return useTaskLinkedMessagesList(slug, key, taskKey);
}

/**
 * Link a message to a task chosen at submit time. The card of that task refetches its block
 * when it is next shown: the link may come from the channel while the card is open elsewhere.
 */
export function useLinkMessage() {
  const queryClient = useQueryClient();
  return useTaskLinkedMessagesLink({
    mutation: {
      onSuccess: (_link, { slug, key, taskKey }) =>
        queryClient.invalidateQueries({
          queryKey: getTaskLinkedMessagesListQueryKey(slug, key, taskKey),
        }),
    },
  });
}

/** Unlink a message; the block refetches, so a link removed elsewhere also disappears. */
export function useUnlinkMessage() {
  const queryClient = useQueryClient();
  return useTaskLinkedMessagesUnlink({
    mutation: {
      onSettled: (_result, _error, { slug, key, taskKey }) =>
        queryClient.invalidateQueries({
          queryKey: getTaskLinkedMessagesListQueryKey(slug, key, taskKey),
        }),
    },
  });
}
