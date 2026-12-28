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
  type MessageResponse,
  REACTION_CHANGED_EVENT,
  ReactionChangedEvent,
} from '@app/contracts';
import { toggleReaction } from '@/features/react';
import {
  assertNotedSession,
  getSessionStamp,
  noteSessionStamp,
  type AppSocket,
  getApiErrorCode,
  getSocket,
  reactionsAdd,
  reactionsRemove,
} from '@/shared/api';
import { noteReactionChange } from './message-copies';
import { messagesQueryKey, refetchMessages } from './messages';
import { unreadWindowsKey } from './unread-window';

type ChannelMessagesData = InfiniteData<GetMessagesResponse>;
/** The page shape every loaded copy of the feed shares: the live feed and the unread windows. */
type FeedPages = InfiniteData<{ messages: MessageResponse[] }>;

export interface ToggleReactionVariables {
  messageId: string;
  emoji: string;
  /** `true` puts the emoji, `false` takes the reader's own back. */
  on: boolean;
}

function rewriteChips<T extends FeedPages>(
  current: T | undefined,
  messageId: string,
  update: (reactions: readonly MessageReaction[]) => MessageReaction[],
): T | undefined {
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
}

/**
 * Rewrites the chips of one cached message wherever it is loaded: the live feed and every unread
 * window of the channel (UL-229), which renders its own copy. Keeps the
 * `InfiniteData { pages, pageParams }` shape and the identity of every untouched page and row
 * (the memoized feed rows skip their re-render). A message outside the loaded pages is left alone.
 */
export function updateMessageReactions(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  update: (reactions: readonly MessageReaction[]) => MessageReaction[],
): void {
  queryClient.setQueryData<ChannelMessagesData>(messagesQueryKey(channelId), (current) =>
    rewriteChips(current, messageId, update),
  );
  queryClient.setQueriesData<FeedPages>({ queryKey: unreadWindowsKey(channelId) }, (current) =>
    rewriteChips(current, messageId, update),
  );
}

/** Reads the server's chips again: the live feed and the open unread windows. */
function reconcile(queryClient: QueryClient, channelId: string): void {
  refetchMessages(queryClient, channelId);
  void queryClient.invalidateQueries({ queryKey: unreadWindowsKey(channelId) });
}

function reactionsMutationKey(channelId: string) {
  return ['reactions', channelId] as const;
}

/**
 * Notes about the toggles under way, per client and session: what an ended session left behind (a
 * toggle answered late, or never sent) says nothing about the next reader's chips.
 */
type SessionNotes<T> = WeakMap<QueryClient, { session: string; notes: T }>;

function notesOf<T>(store: SessionNotes<T>, queryClient: QueryClient, create: () => T): T {
  const session = getSessionStamp();
  let entry = store.get(queryClient);
  if (entry?.session !== session) {
    entry = { session, notes: create() };
    store.set(queryClient, entry);
  }
  return entry.notes;
}

/**
 * Messages that got a `reaction:changed` while this reader's toggle of them was in flight. The
 * toggle's answer may have been read before that change committed, so writing it would put an
 * older count over a newer one: the feed is read again instead.
 */
const changedWhileToggling: SessionNotes<Set<string>> = new WeakMap();

function changedWhileTogglingOf(queryClient: QueryClient): Set<string> {
  return notesOf(changedWhileToggling, queryClient, () => new Set<string>());
}

/**
 * Whether the reader had an emoji on a message before a run of toggles of it that failed: a
 * failed toggle with a later toggle of the same emoji still pending leaves its starting point
 * here, and the last one to fail puts the chip back to it.
 */
const failedBase: SessionNotes<Map<string, boolean>> = new WeakMap();

function failedBaseOf(queryClient: QueryClient): Map<string, boolean> {
  return notesOf(failedBase, queryClient, () => new Map<string, boolean>());
}

/**
 * This reader's toggles of one message (of one emoji, if given) not answered yet, the one being
 * settled included.
 */
function pendingToggles(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  emoji?: string,
): number {
  return queryClient.isMutating({
    mutationKey: reactionsMutationKey(channelId),
    predicate: (mutation) => {
      const variables = mutation.state.variables as ToggleReactionVariables | undefined;
      return (
        variables?.messageId === messageId && (emoji === undefined || variables.emoji === emoji)
      );
    },
  });
}

/**
 * Puts or takes back a reaction with an optimistic chip (UL-246).
 *
 * - Before the request the chip changes at once, and a feed read still in flight is cancelled
 *   (the live feed's and the unread windows'): it started before the change and would land
 *   without it.
 * - On failure the chip goes back to whether the reader had the emoji before the toggle, not to a
 *   snapshot of the chips, so another chip toggled meanwhile (or a live message that arrived) is
 *   not undone with it. With a later toggle of the same emoji still pending, the chip is left to
 *   that one and the starting point is handed on: a put and a take-back that both fail end where
 *   they began, not with a chip the server never had.
 * - On success the server's summary replaces the optimistic chips — unless another toggle of the
 *   message is still queued, whose optimistic chip the older summary would wipe; the last one in
 *   the queue writes the truth.
 * - A `reaction:changed` that came in during a toggle is not in its answer's guess: the last toggle
 *   of the message to settle, either way, reads the chips again.
 * - Toggles of one channel run one after another (`scope`): a quick put-and-take-back must reach
 *   the server in that order, or the server could end with the opposite of what the chip shows.
 *   The server makes each step idempotent, so a double click never creates a duplicate.
 */
export function useToggleReaction(
  channelId: string,
  callbacks: { onError?: (error: unknown) => void } = {},
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: reactionsMutationKey(channelId),
    scope: { id: `reactions:${channelId}` },
    mutationFn: (variables: ToggleReactionVariables) => {
      assertNotedSession(variables);
      const { messageId, emoji, on } = variables;
      return on
        ? reactionsAdd(channelId, messageId, emoji)
        : reactionsRemove(channelId, messageId, emoji);
    },
    onMutate: async (variables) => {
      const { messageId, emoji, on } = variables;
      const session = noteSessionStamp(variables);
      await Promise.all([
        queryClient.cancelQueries({ queryKey: messagesQueryKey(channelId) }),
        queryClient.cancelQueries({ queryKey: unreadWindowsKey(channelId) }),
      ]);
      // Whether the reader had the emoji before this step: a second put queued behind the first
      // starts from "had it", so its rollback does not take back what the first one put.
      let hadIt = false;
      // The session ended during the wait: the chips are the next reader's, nothing will be sent.
      if (session !== getSessionStamp()) return { hadIt, session };
      updateMessageReactions(queryClient, channelId, messageId, (chips) => {
        hadIt = chips.some((chip) => chip.emoji === emoji && chip.mine);
        return toggleReaction(chips, emoji, on);
      });
      return { hadIt, session };
    },
    onSuccess: (summary, { messageId, emoji }, context) => {
      // The summary says which reactions are `mine`: another account's must not land.
      if (context.session !== getSessionStamp()) return;
      failedBaseOf(queryClient).delete(`${channelId}:${messageId}:${emoji}`);
      // Only toggles of this message can be wiped by its older summary; one queued on another
      // message must not keep this one unreconciled.
      const last = pendingToggles(queryClient, channelId, messageId) <= 1;
      const changed = changedWhileTogglingOf(queryClient);
      const key = `${channelId}:${messageId}`;
      if (last) updateMessageReactions(queryClient, channelId, messageId, () => summary.reactions);
      if (!changed.has(key)) {
        // A read that began after the click can have missed it, and its event can be lost. Each
        // click of the queue is noted: the last summary does not name an emoji an earlier one took
        // back, and the last click can fail.
        const { reactions } = summary;
        const mine = new Map([
          [emoji, false],
          ...reactions.map((chip) => [chip.emoji, chip.mine] as const),
        ]);
        noteReactionChange(queryClient, channelId, { messageId, mine, reactions });
      } else if (last) {
        changed.delete(key);
        reconcile(queryClient, channelId);
      }
    },
    onError: (error, { messageId, emoji }, context) => {
      if (context && context.session !== getSessionStamp()) return;
      const bases = failedBaseOf(queryClient);
      const baseKey = `${channelId}:${messageId}:${emoji}`;
      const base = bases.get(baseKey) ?? context?.hadIt;
      bases.delete(baseKey);
      if (base !== undefined) {
        if (pendingToggles(queryClient, channelId, messageId, emoji) > 1) {
          bases.set(baseKey, base);
        } else {
          updateMessageReactions(queryClient, channelId, messageId, (chips) =>
            toggleReaction(chips, emoji, base),
          );
        }
      }
      if (
        pendingToggles(queryClient, channelId, messageId) <= 1 &&
        changedWhileTogglingOf(queryClient).delete(`${channelId}:${messageId}`)
      ) {
        reconcile(queryClient, channelId);
      }
      // The message is gone or out of reach: the feed shows what the server has.
      if (getApiErrorCode(error)?.code === 'message.not_found') {
        void queryClient.invalidateQueries({ queryKey: messagesQueryKey(channelId) });
        void queryClient.invalidateQueries({ queryKey: unreadWindowsKey(channelId) });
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
 * - A page on its way was perhaps read before the change: it takes it as it lands, whether the
 *   message is loaded already or comes with that page (`noteReactionChange`). The read is neither
 *   cancelled nor repeated, so a busy channel does not keep an older page from loading.
 * - A malformed payload or another channel's event is ignored.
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
  noteReactionChange(queryClient, channelId, {
    messageId: event.messageId,
    mine: own ? new Map([[event.emoji, event.actorReacted]]) : undefined,
    reactions: event.reactions,
  });
  updateMessageReactions(queryClient, channelId, event.messageId, (chips) => {
    const local = new Map(chips.map((chip) => [chip.emoji, chip]));
    const next: MessageReaction[] = [];
    for (const { emoji, count } of event.reactions) {
      if (pending.has(emoji)) {
        const chip = local.get(emoji);
        if (chip) next.push(chip);
        continue;
      }
      const mine =
        own && emoji === event.emoji ? event.actorReacted : (local.get(emoji)?.mine ?? false);
      next.push({ emoji, count, mine });
    }
    for (const emoji of pending) {
      const chip = local.get(emoji);
      if (chip !== undefined && !next.includes(chip)) next.push(chip);
    }
    return next;
  });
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
