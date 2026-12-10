import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  type GetPinsResponse,
  MESSAGE_DELETED_EVENT,
  MESSAGE_UPDATED_EVENT,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  PIN_ADDED_EVENT,
  PIN_REMOVED_EVENT,
  PinAddedEvent,
  PinRemovedEvent,
} from '@app/contracts';
import { type AppSocket, getPinsListQueryKey, getSocket, registerCatchUp } from '@/shared/api';
import { withoutPin, withPin } from './pins';

/**
 * Keeps the open channel's pin list live (UL-249). Both the row marks and the "Pinned" panel read
 * the same query, so one cache patch updates them together:
 * - `pin:added` / `pin:removed` from the other readers' pins and unpins;
 * - `message:updated` refreshes the copy of a pinned message, `message:deleted` drops its pin
 *   (the server removes it in the delete transaction and sends no `pin:removed`);
 * - subscribing and every `connect` refetch the list: the Redis adapter keeps no missed events,
 *   so a pin made while the channel was closed or the socket was down is only seen by asking
 *   again (the cached list may still count as fresh);
 * - a pin event also refetches after its patch: a `GET` that read the database before the commit
 *   would otherwise overwrite the patch, and events of quick successive changes may arrive out
 *   of commit order. The patch makes the change instant, the refetch makes it right.
 * Events of other channels and invalid payloads are ignored.
 */
export function subscribeToChannelPins(
  channelId: string,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const queryKey = getPinsListQueryKey(channelId);
  const patch = (update: (list: GetPinsResponse | undefined) => GetPinsResponse | undefined) => {
    // Only a list that was loaded is patched: an absent one is fetched whole when it is needed.
    if (queryClient.getQueryData(queryKey) === undefined) return;
    queryClient.setQueryData<GetPinsResponse>(queryKey, update);
  };
  const refetch = () => {
    // Restarts a fetch in flight: it may hold a snapshot from before the change.
    void queryClient.invalidateQueries({ queryKey });
  };
  const onPinAdded = (payload: unknown) => {
    const parsed = PinAddedEvent.safeParse(payload);
    if (!parsed.success || parsed.data.pin.channelId !== channelId) return;
    const { pin } = parsed.data;
    patch((list) => withPin(list, pin));
    refetch();
  };
  const onPinRemoved = (payload: unknown) => {
    const parsed = PinRemovedEvent.safeParse(payload);
    if (!parsed.success || parsed.data.channelId !== channelId) return;
    const { messageId } = parsed.data;
    patch((list) => withoutPin(list, messageId));
    refetch();
  };
  const onMessageUpdated = (payload: unknown) => {
    const parsed = MessageUpdatedEvent.safeParse(payload);
    if (!parsed.success || parsed.data.message.channelId !== channelId) return;
    const { message } = parsed.data;
    patch(
      (list) =>
        list && {
          pins: list.pins.map((pin) =>
            // A late copy never replaces a newer one: the version only grows.
            pin.messageId === message.id && message.version >= pin.message.version
              ? { ...pin, message }
              : pin,
          ),
        },
    );
  };
  const onMessageDeleted = (payload: unknown) => {
    const parsed = MessageDeletedEvent.safeParse(payload);
    if (!parsed.success || parsed.data.message.channelId !== channelId) return;
    const { id } = parsed.data.message;
    patch((list) => withoutPin(list, id));
    refetch();
  };
  // The refetch is not awaited: a slow pins list must not hold the "syncing" state up after the
  // messages have caught up.
  const unregisterCatchUp = registerCatchUp(() => {
    void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
    return Promise.resolve();
  });

  socket.on(PIN_ADDED_EVENT, onPinAdded);
  socket.on(PIN_REMOVED_EVENT, onPinRemoved);
  socket.on(MESSAGE_UPDATED_EVENT, onMessageUpdated);
  socket.on(MESSAGE_DELETED_EVENT, onMessageDeleted);
  // Events of this channel were not delivered while it was closed: read the list again. A first
  // load in flight is joined, not restarted.
  void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });

  return () => {
    unregisterCatchUp();
    socket.off(PIN_ADDED_EVENT, onPinAdded);
    socket.off(PIN_REMOVED_EVENT, onPinRemoved);
    socket.off(MESSAGE_UPDATED_EVENT, onMessageUpdated);
    socket.off(MESSAGE_DELETED_EVENT, onMessageDeleted);
  };
}

/** Subscribes the open channel's pin list to live updates while the component is mounted. */
export function useLiveChannelPins(channelId: string): void {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToChannelPins(channelId, queryClient, getSocket()),
    [channelId, queryClient],
  );
}
