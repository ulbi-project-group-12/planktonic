import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { GetPinsResponse, PinResponse } from '@app/contracts';
import {
  getSessionStamp,
  getPinsListQueryKey,
  usePinsList,
  usePinsPin,
  usePinsUnpin,
} from '@/shared/api';

const NO_PINS: ReadonlySet<string> = new Set();

/** The channel's pins, the newest pin first (UL-248). Shared by the panel and the row marks. */
export function useChannelPins(channelId: string) {
  return usePinsList(channelId);
}

/** Ids of the pinned messages, for the mark on the row and the Pin/Unpin menu choice. */
export function usePinnedMessageIds(channelId: string): ReadonlySet<string> {
  const pins = useChannelPins(channelId).data?.pins;
  return useMemo(
    () => (pins === undefined ? NO_PINS : new Set(pins.map((pin) => pin.messageId))),
    [pins],
  );
}

/** The list with `pin` first and no other copy of it: the server orders the newest pin first. */
export function withPin(list: GetPinsResponse | undefined, pin: PinResponse): GetPinsResponse {
  const others = (list?.pins ?? []).filter((item) => item.messageId !== pin.messageId);
  return { pins: [pin, ...others] };
}

/** The list without the pin of `messageId`. */
export function withoutPin(
  list: GetPinsResponse | undefined,
  messageId: string,
): GetPinsResponse | undefined {
  return list && { pins: list.pins.filter((item) => item.messageId !== messageId) };
}

/**
 * Pin and unpin (`PUT` / `DELETE /channels/:channelId/pins/:messageId`). Both are idempotent on
 * the server; the cache is updated from the answer, then refetched, so a pin someone else made
 * meanwhile shows up too (live updates for everyone are UL-249).
 */
export function usePinActions(channelId: string) {
  const queryClient = useQueryClient();
  const queryKey = getPinsListQueryKey(channelId);
  const refetch = () => queryClient.invalidateQueries({ queryKey });
  // An answer of an ended session writes nothing: `withPin` would make a list out of nothing.
  const onMutate = () => ({ session: getSessionStamp() });
  const pin = usePinsPin({
    mutation: {
      onMutate,
      onSuccess: (pinned, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData<GetPinsResponse>(queryKey, (list) => withPin(list, pinned));
      },
      onSettled: refetch,
    },
  });
  const unpin = usePinsUnpin({
    mutation: {
      onMutate,
      onSuccess: (_, { messageId }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData<GetPinsResponse>(queryKey, (list) => withoutPin(list, messageId));
      },
      onSettled: refetch,
    },
  });
  return { pin, unpin };
}

/** A deleted message loses its pin on the server (UL-248): drop it from the cached list too. */
export function forgetPinnedMessage(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
): void {
  queryClient.setQueryData<GetPinsResponse>(getPinsListQueryKey(channelId), (list) =>
    withoutPin(list, messageId),
  );
}
