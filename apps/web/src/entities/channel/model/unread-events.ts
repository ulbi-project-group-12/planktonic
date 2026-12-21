import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  MENTION_NEW_EVENT,
  MentionNewEvent,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  MessageDeletedEvent,
  MessageNewEvent,
  MessageUpdatedEvent,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
} from '@app/contracts';
import { type AppSocket, getAuthMeQueryKey, getSocket, sessionStore } from '@/shared/api';
import {
  applyChannelMention,
  applyChannelMessage,
  applyChannelOwnMessage,
  applyChannelRead,
  findChannelUnread,
  forgetMention,
  newestLiveForeign,
  noteDeletedMessage,
} from './unread-cache';
import { createUnreadReload } from './unread-reload';

/**
 * The live sidebar counters (UL-230), one subscription per app:
 * - `read:updated` (another tab or device of this user read a channel) moves the pointer forward;
 * - `message:new` from someone else adds one to the channel's counter, the open channel's too: a
 *   message is read only once it has been on screen in an active tab (UL-231), and then the mark's
 *   reply brings the counter down. The user's own message moves the local pointer only when no
 *   foreign unread position lies before it, exactly as the server decided in its transaction
 *   (UL-787), and only as far as the live positions prove that interval; an unproven gap reloads
 *   the server state instead of guessing. It never clears foreign unread messages by itself
 *   (UL-788);
 * - `mention:new` raises the channel's mention counter (UL-236), the open channel's too, for the
 *   same reason; the mark's reply brings it down with the unread count;
 * - `message:updated` / `message:deleted` may take a mention away (the server drops it with the
 *   message or with the edit that removed it, UL-587): a channel still showing mentions above its
 *   pointer reloads its lists. Seqs stay gapless, so the unread count does not change.
 * Events are at most once: a reconnect refetches the lists (the channel access catch-up), and the
 * refetched counts win. A list that fails to load, or an event that skips a `seq`, is put right by
 * another load (`createUnreadReload`, UL-800). A malformed payload is ignored.
 */
export function subscribeToUnread(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const reload = createUnreadReload(queryClient);
  const onReadUpdated = (payload: unknown) => {
    const parsed = ReadUpdatedEvent.safeParse(payload);
    if (!parsed.success) return;
    const { channelId, lastReadSeq } = parsed.data;
    const read = BigInt(lastReadSeq);
    const before = findChannelUnread(queryClient, channelId);
    const moved = before !== undefined && read > BigInt(before.lastReadSeq);
    // The server may have counted before a newer message: only a fresh list knows.
    const uncertain = moved && newestLiveForeign(queryClient, channelId) > read;
    applyChannelRead(queryClient, parsed.data, uncertain);
    // An older api sends no counts: what this tab cannot subtract itself would stay for ever.
    const uncounted =
      moved && (parsed.data.unreadCount === undefined || parsed.data.mentionCount === undefined);
    if (uncertain || uncounted) reload.suspectAll(channelId);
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
      const effect = applyChannelOwnMessage(queryClient, { channelId, seq }, reload.failed);
      if (effect === 'uncertain') {
        // Events may be overtaken. When the rows before this own send are not all known, only the
        // server can say whether its transaction moved the pointer; reload the unread lists.
        reload.now();
      }
    } else {
      reload.messageCounted(channelId, applyChannelMessage(queryClient, { channelId, seq }));
    }
  };
  const onMentionNew = (payload: unknown) => {
    const parsed = MentionNewEvent.safeParse(payload);
    if (!parsed.success) return;
    applyChannelMention(queryClient, parsed.data);
    // The event comes after the commit, so a list loaded in between already counts this mention:
    // mentions are rare, so the lists are simply reloaded and the server count wins.
    reload.now();
  };
  const onMessageUpdated = (payload: unknown) => {
    const parsed = MessageUpdatedEvent.safeParse(payload);
    if (parsed.success) reload.now(forgetMention(queryClient, parsed.data.message));
  };
  const onMessageDeleted = (payload: unknown) => {
    const parsed = MessageDeletedEvent.safeParse(payload);
    if (!parsed.success) return;
    noteDeletedMessage(queryClient, parsed.data.message);
    reload.now(forgetMention(queryClient, parsed.data.message));
  };
  socket.on(READ_UPDATED_EVENT, onReadUpdated);
  socket.on(MESSAGE_NEW_EVENT, onMessageNew);
  socket.on(MENTION_NEW_EVENT, onMentionNew);
  socket.on(MESSAGE_UPDATED_EVENT, onMessageUpdated);
  socket.on(MESSAGE_DELETED_EVENT, onMessageDeleted);
  return () => {
    reload.stop();
    socket.off(READ_UPDATED_EVENT, onReadUpdated);
    socket.off(MESSAGE_NEW_EVENT, onMessageNew);
    socket.off(MENTION_NEW_EVENT, onMentionNew);
    socket.off(MESSAGE_UPDATED_EVENT, onMessageUpdated);
    socket.off(MESSAGE_DELETED_EVENT, onMessageDeleted);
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
