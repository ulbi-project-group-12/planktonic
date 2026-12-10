import { useEffect } from 'react';
import {
  type InfiniteData,
  type QueryClient,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type GetMessagesResponse,
  type MessageReaction,
  REACTION_CHANGED_EVENT,
  ReactionChangedEvent,
} from '@app/contracts';
import { toggleReaction } from '@/features/react';
import {
  type AppSocket,
  getApiErrorCode,
  getSocket,
  reactionsAdd,
  reactionsRemove,
} from '@/shared/api';
import { messagesQueryKey, refetchMessages } from './messages';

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
 * Messages that got a `reaction:changed` while this reader's toggle of them was in flight, per
 * client. The toggle's answer may have been read before that change committed, so writing it
 * would put an older count over a newer one: the feed is read again instead.
 */
const changedWhileToggling = new WeakMap<QueryClient, Set<string>>();

function changedWhileTogglingOf(queryClient: QueryClient): Set<string> {
  let messages = changedWhileToggling.get(queryClient);
  if (!messages) {
    messages = new Set();
    changedWhileToggling.set(queryClient, messages);
  }
  return messages;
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
      if (changedWhileTogglingOf(queryClient).delete(`${channelId}:${messageId}`)) {
        refetchMessages(queryClient, channelId);
      }
    },
    onError: (error, { messageId, emoji, on }, context) => {
      changedWhileTogglingOf(queryClient).delete(`${channelId}:${messageId}`);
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

/** The emojis of this reader's toggles of one message that have not been answered yet. */
function pendingEmojis(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
): Set<string> {
  const mutations = queryClient.getMutationCache().findAll({
    mutationKey: reactionsMutationKey(channelId),
    status: 'pending',
  });
  const emojis = new Set<string>();
  for (const mutation of mutations) {
    const variables = mutation.state.variables as ToggleReactionVariables | undefined;
    if (variables?.messageId === messageId) emojis.add(variables.emoji);
  }
  return emojis;
}

/**
 * Applies a `reaction:changed` (UL-247) to the cached message, wherever it is loaded.
 *
 * - The event carries the message's full counts after the change, so it replaces the chips rather
 *   than adding to them: the reader's own put coming back after the optimistic chip does not count
 *   twice, and a lost event is mended by the next one.
 * - `mine` is per reader and not in the event: each chip keeps its own, except the changed emoji
 *   when the actor is this reader (a put from another tab of theirs).
 * - A chip this reader is toggling right now keeps its optimistic state: the toggle's own answer
 *   writes the truth for it (`useToggleReaction`).
 * - A malformed payload, another channel's event or a message outside the loaded pages is ignored.
 */
export function applyReactionChangedEvent(
  queryClient: QueryClient,
  channelId: string,
  payload: unknown,
  currentUserId: string | undefined,
): void {
  const parsed = ReactionChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('reaction:changed: ignored an invalid payload', parsed.error);
    return;
  }
  const event = parsed.data;
  if (event.channelId.toLowerCase() !== channelId.toLowerCase()) return;
  const own = currentUserId?.toLowerCase() === event.actorId.toLowerCase();
  const pending = pendingEmojis(queryClient, channelId, event.messageId);
  if (pending.size > 0) changedWhileTogglingOf(queryClient).add(`${channelId}:${event.messageId}`);
  const loaded =
    queryClient
      .getQueryData<ChannelMessagesData>(messagesQueryKey(channelId))
      ?.pages.some((page) => page.messages.some((message) => message.id === event.messageId)) ??
    false;
  updateMessageReactions(queryClient, channelId, event.messageId, (chips) => {
    const local = new Map(chips.map((chip) => [chip.emoji, chip]));
    const next: MessageReaction[] = [];
    for (const { emoji, count } of event.reactions) {
      if (pending.has(emoji)) {
        const chip = local.get(emoji);
        if (chip) next.push(chip);
        continue;
      }
      const mine = own && emoji === event.emoji ? event.added : (local.get(emoji)?.mine ?? false);
      next.push({ emoji, count, mine });
    }
    for (const emoji of pending) {
      const chip = local.get(emoji);
      if (chip !== undefined && !next.includes(chip)) next.push(chip);
    }
    return next;
  });
  // A feed read already in flight started before this change and would land without it.
  if (loaded && queryClient.isFetching({ queryKey: messagesQueryKey(channelId) }) > 0) {
    refetchMessages(queryClient, channelId);
  }
}

/**
 * Listens for `reaction:changed` of one channel while its feed is open. Events missed while the
 * socket was down need no catch-up of their own: the message catch-up after a reconnect reads the
 * loaded pages again, chips included. A reader kept in the history window is the gap — their
 * chips wait for the next change of that message or the return to the latest page.
 *
 * The server publishes after each commit, but two changes of one message close together can reach
 * readers in either order (no version on reactions): the older counts then stand until the next
 * change or the periodic newest-page read.
 */
export function subscribeToChannelReactions(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
  currentUserId: string | undefined,
): () => void {
  const onChanged = (payload: unknown) => {
    applyReactionChangedEvent(queryClient, channelId, payload, currentUserId);
  };
  socket.on(REACTION_CHANGED_EVENT, onChanged);
  return () => {
    socket.off(REACTION_CHANGED_EVENT, onChanged);
  };
}

export function useLiveChannelReactions(
  channelId: string,
  currentUserId: string | undefined,
): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToChannelReactions(channelId, queryClient, getSocket(), currentUserId),
    [channelId, queryClient, currentUserId],
  );
}
