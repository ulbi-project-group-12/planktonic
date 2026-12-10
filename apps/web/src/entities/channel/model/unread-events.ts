import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
} from '@app/contracts';
import { type AppSocket, getAuthMeQueryKey, getSocket, sessionStore } from '@/shared/api';
import { applyChannelMessage, applyChannelRead, isChannelOpen } from './unread-cache';

/**
 * The live sidebar counters (UL-230), one subscription per app:
 * - `read:updated` (another tab or device of this user read a channel) moves the pointer forward;
 * - `message:new` in a channel this tab does not show raises its counter; the user's own message
 *   counts as read, as it does on the server.
 * Events are at most once: a reconnect refetches the lists (the channel access catch-up), and the
 * refetched counts win. A malformed payload is ignored.
 */
export function subscribeToUnread(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const onReadUpdated = (payload: unknown) => {
    const parsed = ReadUpdatedEvent.safeParse(payload);
    if (parsed.success) applyChannelRead(queryClient, parsed.data);
  };
  const onMessageNew = (payload: unknown) => {
    const parsed = MessageNewEvent.safeParse(payload);
    if (!parsed.success) return;
    const { channelId, seq, authorId } = parsed.data.message;
    const me = queryClient.getQueryData<{ id: string }>(getAuthMeQueryKey())?.id;
    if (me?.toLowerCase() === authorId.toLowerCase()) {
      applyChannelRead(queryClient, { channelId, lastReadSeq: seq, unreadCount: 0 });
    } else if (!isChannelOpen(channelId)) {
      applyChannelMessage(queryClient, { channelId, seq });
    }
  };
  socket.on(READ_UPDATED_EVENT, onReadUpdated);
  socket.on(MESSAGE_NEW_EVENT, onMessageNew);
  return () => {
    socket.off(READ_UPDATED_EVENT, onReadUpdated);
    socket.off(MESSAGE_NEW_EVENT, onMessageNew);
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
