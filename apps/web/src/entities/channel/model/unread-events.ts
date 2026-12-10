import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  MENTION_NEW_EVENT,
  MentionNewEvent,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
} from '@app/contracts';
import { type AppSocket, getAuthMeQueryKey, getSocket, sessionStore } from '@/shared/api';
import {
  applyChannelMention,
  applyChannelMessage,
  applyChannelRead,
  isChannelOpen,
  isUnreadListKey,
  refetchLoadingUnreadLists,
} from './unread-cache';

/**
 * The live sidebar counters (UL-230), one subscription per app:
 * - `read:updated` (another tab or device of this user read a channel) moves the pointer forward;
 * - `message:new` in a channel this tab does not show raises its counter; the user's own message
 *   counts as read, as it does on the server;
 * - `mention:new` in a channel this tab does not show raises its mention counter (UL-236). In an
 *   open channel the message is read on arrival, so the mention is too.
 * Events are at most once: a reconnect refetches the lists (the channel access catch-up), and the
 * refetched counts win. A malformed payload is ignored.
 */
export function subscribeToUnread(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const onReadUpdated = (payload: unknown) => {
    const parsed = ReadUpdatedEvent.safeParse(payload);
    if (!parsed.success) return;
    applyChannelRead(queryClient, parsed.data);
    refetchLoadingUnreadLists(queryClient);
  };
  const onMessageNew = (payload: unknown) => {
    const parsed = MessageNewEvent.safeParse(payload);
    if (!parsed.success) return;
    const { channelId, seq, authorId } = parsed.data.message;
    const me = queryClient.getQueryData<{ id: string }>(getAuthMeQueryKey())?.id;
    // Until the user is known, a message cannot be told apart from their own: leave it to the
    // next list load rather than count the user's own message as unread.
    if (me === undefined) return;
    if (me.toLowerCase() === authorId.toLowerCase()) {
      // No server count: a newer message from someone else may have arrived first.
      applyChannelRead(queryClient, { channelId, lastReadSeq: seq });
    } else if (!isChannelOpen(channelId)) {
      applyChannelMessage(queryClient, { channelId, seq });
    } else {
      return;
    }
    refetchLoadingUnreadLists(queryClient);
  };
  const onMentionNew = (payload: unknown) => {
    const parsed = MentionNewEvent.safeParse(payload);
    if (!parsed.success || isChannelOpen(parsed.data.channelId)) return;
    applyChannelMention(queryClient, parsed.data);
    // The event comes after the commit, so a list loaded in between already counts this mention:
    // mentions are rare, so the lists are simply reloaded and the server count wins.
    void queryClient.invalidateQueries({ predicate: (query) => isUnreadListKey(query.queryKey) });
  };
  socket.on(READ_UPDATED_EVENT, onReadUpdated);
  socket.on(MESSAGE_NEW_EVENT, onMessageNew);
  socket.on(MENTION_NEW_EVENT, onMentionNew);
  return () => {
    socket.off(READ_UPDATED_EVENT, onReadUpdated);
    socket.off(MESSAGE_NEW_EVENT, onMessageNew);
    socket.off(MENTION_NEW_EVENT, onMentionNew);
  };
}

/** Attached only while somebody is signed in, like the channel access events (UL-184). */
export function useUnreadEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToUnread(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
