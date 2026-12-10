import {
  type InfiniteData,
  type QueryClient,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import type { GetMessagesResponse, MessageReaction } from '@app/contracts';
import { toggleReaction } from '@/features/react';
import { getApiErrorCode, reactionsAdd, reactionsRemove } from '@/shared/api';
import { messagesQueryKey } from './messages';

type ChannelMessagesData = InfiniteData<GetMessagesResponse>;

export interface ToggleReactionVariables {
  messageId: string;
  emoji: string;
  /** `true` puts the emoji, `false` takes the reader's own back. */
  on: boolean;
}

/**
 * Rewrites the chips of one cached message, in whichever page holds it, keeping the
 * `InfiniteData { pages, pageParams }` shape and the identity of every untouched page and row
 * (the memoized feed rows skip their re-render). A message outside the loaded pages is left alone.
 */
export function updateMessageReactions(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  update: (reactions: readonly MessageReaction[]) => MessageReaction[],
): void {
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (current) => {
    if (!current) return current;
    const pages = current.pages.map((page) => {
      if (!page.messages.some((message) => message.id === messageId)) return page;
      return {
        ...page,
        messages: page.messages.map((message) =>
          message.id === messageId
            ? { ...message, reactions: update(message.reactions ?? []) }
            : message,
        ),
      };
    });
    return pages.some((page, index) => page !== current.pages[index])
      ? { ...current, pages }
      : current;
  });
}

function reactionsMutationKey(channelId: string) {
  return ['reactions', channelId] as const;
}

/**
 * Puts or takes back a reaction with an optimistic chip (UL-246).
 *
 * - Before the request the chip changes at once, and a feed read still in flight is cancelled:
 *   it started before the change and would land without it.
 * - On failure the chip goes back by the inverse toggle, not by restoring a snapshot, so another
 *   chip toggled meanwhile (or a live message that arrived) is not undone with it.
 * - On success the server's summary replaces the optimistic chips — unless another toggle of the
 *   channel is still queued, whose optimistic chip the older summary would wipe; the last one in
 *   the queue writes the truth.
 * - Toggles of one channel run one after another (`scope`): a quick put-and-take-back must reach
 *   the server in that order, or the server could end with the opposite of what the chip shows.
 *   The server makes each step idempotent, so a double click never creates a duplicate.
 */
export function useToggleReaction(
  channelId: string,
  callbacks: { onError?: (error: unknown) => void } = {},
) {
  const queryClient = useQueryClient();
  const mutationKey = reactionsMutationKey(channelId);
  return useMutation({
    mutationKey,
    scope: { id: `reactions:${channelId}` },
    mutationFn: ({ messageId, emoji, on }: ToggleReactionVariables) =>
      on ? reactionsAdd(channelId, messageId, emoji) : reactionsRemove(channelId, messageId, emoji),
    onMutate: async ({ messageId, emoji, on }) => {
      await queryClient.cancelQueries({ queryKey: messagesQueryKey(channelId) });
      // Whether this step changed the chip: a second put of the same emoji queued behind the first
      // changes nothing, and its rollback must not take back the reaction the first one put.
      let changed = false;
      updateMessageReactions(queryClient, channelId, messageId, (chips) => {
        const next = toggleReaction(chips, emoji, on);
        changed = next.length !== chips.length || next.some((chip, i) => chip !== chips[i]);
        return next;
      });
      return { changed };
    },
    onSuccess: (summary, { messageId }) => {
      // Only toggles of this message can be wiped by its older summary; one queued on another
      // message must not keep this one unreconciled.
      const pendingHere = queryClient.isMutating({
        mutationKey,
        predicate: (mutation) =>
          (mutation.state.variables as ToggleReactionVariables | undefined)?.messageId ===
          messageId,
      });
      if (pendingHere > 1) return;
      updateMessageReactions(queryClient, channelId, messageId, () => summary.reactions);
    },
    onError: (error, { messageId, emoji, on }, context) => {
      if (context?.changed !== false) {
        updateMessageReactions(queryClient, channelId, messageId, (chips) =>
          toggleReaction(chips, emoji, !on),
        );
      }
      // The message is gone or out of reach: the feed shows what the server has.
      if (getApiErrorCode(error)?.code === 'message.not_found') {
        void queryClient.invalidateQueries({ queryKey: messagesQueryKey(channelId) });
      }
      callbacks.onError?.(error);
    },
  });
}
