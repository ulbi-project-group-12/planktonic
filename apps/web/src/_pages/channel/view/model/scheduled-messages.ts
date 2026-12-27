import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  SCHEDULED_MESSAGE_MAX_DAYS_AHEAD,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
  type ScheduledMessageResponse,
  type ScheduledMessagesChangedEvent,
} from '@app/contracts';
import {
  getApiErrorCode,
  getScheduledMessagesListQueryKey,
  getSocket,
  registerCatchUp,
  scheduledMessagesCreate,
  scheduledMessagesList,
  useScheduledMessagesCreate,
  useScheduledMessagesDelete,
  useScheduledMessagesList,
  useScheduledMessagesSendNow,
  useScheduledMessagesUpdate,
} from '@/shared/api';
import { classifySendError, keyOf, OfflineError } from './outgoing-messages';

/** How long a check of a scheduling whose answer was lost may take. */
const CHECK_TIMEOUT_MS = 5_000;

/**
 * Scheduled messages of one channel (UL-201), the author's own. The list is read on open and
 * refetched on `scheduled-messages:changed` (the worker sent one or could not, another tab changed
 * one), so a failed send shows its error here instead of silence.
 */
export function useChannelScheduledMessages(channelId: string) {
  const queryClient = useQueryClient();
  const params = { channelId };
  const query = useScheduledMessagesList(params);

  useEffect(() => {
    const socket = getSocket();
    const onChanged = (event: ScheduledMessagesChangedEvent) => {
      if (event.channelId.toLowerCase() !== channelId.toLowerCase()) return;
      void queryClient.invalidateQueries({
        queryKey: getScheduledMessagesListQueryKey({ channelId }),
      });
    };
    socket.on(SCHEDULED_MESSAGES_CHANGED_EVENT, onChanged);
    // Events are not replayed after a reconnect: a send the worker finished meanwhile would stay
    // "pending" here. Read the list again on every reconnect; not awaited, so a slow list does not
    // hold up "syncing".
    const unregisterCatchUp = registerCatchUp(() => {
      void queryClient.invalidateQueries(
        { queryKey: getScheduledMessagesListQueryKey({ channelId }) },
        { cancelRefetch: false },
      );
      return Promise.resolve();
    });
    return () => {
      unregisterCatchUp();
      socket.off(SCHEDULED_MESSAGES_CHANGED_EVENT, onChanged);
    };
  }, [channelId, queryClient]);

  return query;
}

/** Every change refetches the channel's list: the server orders it and owns the status. */
export function useInvalidateScheduled(channelId: string) {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({ queryKey: getScheduledMessagesListQueryKey({ channelId }) });
}

export function useScheduleMessage(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  return useScheduledMessagesCreate({
    mutation: {
      // As a send (`useSendMessage`): offline it fails at once. A paused one would go out behind
      // the author's back after the reconnect.
      networkMode: 'always',
      mutationFn: async ({ channelId: id, data }) => {
        if (!navigator.onLine) throw new OfflineError();
        return scheduledMessagesCreate(id, data);
      },
      // Not awaited: the author hears the outcome without waiting for the list.
      onSettled: () => {
        void invalidate();
      },
    },
  });
}

/**
 * Whether a failed scheduling may be stored all the same (UL-1039). A lost answer always leaves
 * that open. After an earlier lost one (`inDoubt`) a refusal says nothing about the earlier request,
 * except the two the server gives only after it has looked the key up.
 */
export function mayBeScheduled(error: unknown, inDoubt: boolean): boolean {
  if (classifySendError(error).outcomeUnknown) return true;
  return inDoubt && !isKeyFree(error) && !isKeyOfAnotherChannel(error);
}

/** The time is checked only for a key that is not stored (`ScheduledMessagesService.create`). */
const isKeyFree = (error: unknown) =>
  getApiErrorCode(error)?.code === 'scheduled_message.send_at_invalid';

const isKeyOfAnotherChannel = (error: unknown) =>
  getApiErrorCode(error)?.code === 'message.client_msg_id_reused';

/**
 * Looks for a scheduling whose answer was lost in the author's list, read now: a cached one may be
 * older than the request. `undefined` proves nothing: the read may have failed, the request may
 * still be on its way, and a message sent meanwhile has left the list.
 */
export async function findInScheduledList(
  channelId: string,
  clientMsgId: string,
): Promise<ScheduledMessageResponse | undefined> {
  try {
    const list = await scheduledMessagesList({ channelId }, { timeoutMs: CHECK_TIMEOUT_MS });
    return list.scheduledMessages.find((item) => keyOf(item.clientMsgId) === keyOf(clientMsgId));
  } catch {
    return undefined;
  }
}

/**
 * Asks the server what it has under the key of a scheduling, a message already sent included;
 * `undefined` when it has nothing. Throws when there is no clear answer.
 *
 * This is the create request with a time in the past. It can store nothing: a stored key gives its
 * row back whatever the time says, and a new one with a past time is refused.
 */
export async function askForScheduled(
  channelId: string,
  { clientMsgId, body }: { clientMsgId: string; body: string },
): Promise<ScheduledMessageResponse | undefined> {
  try {
    return await scheduledMessagesCreate(
      channelId,
      { clientMsgId, body, sendAt: new Date(0).toISOString() },
      { timeoutMs: CHECK_TIMEOUT_MS },
    );
  } catch (error) {
    if (isKeyFree(error)) return undefined;
    throw error;
  }
}

export function useUpdateScheduledMessage(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  return useScheduledMessagesUpdate({ mutation: { onSettled: invalidate } });
}

/** The message itself reaches the feed as `message:new`, like any send. */
export function useSendScheduledMessageNow(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  return useScheduledMessagesSendNow({ mutation: { onSettled: invalidate } });
}

export function useDeleteScheduledMessage(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  return useScheduledMessagesDelete({ mutation: { onSettled: invalidate } });
}

/**
 * The zone to show a send time in: the browser's, the one the presets and the date input work in.
 * next-intl would otherwise format in the zone the server rendered the provider with (UTC).
 */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export type SchedulePreset = 'in1Hour' | 'tomorrowMorning' | 'mondayMorning';

const MORNING_HOUR = 9;

/**
 * The ready-made times of the send menu, in the browser's time zone: the author picks "tomorrow at
 * 9:00" as their own 9:00, and the instant goes to the server in UTC. "Monday" is the next Monday
 * (a week ahead on a Monday).
 */
export function schedulePresetTime(preset: SchedulePreset, now: Date): Date {
  if (preset === 'in1Hour') return new Date(now.getTime() + 60 * 60 * 1000);
  const date = new Date(now);
  date.setHours(MORNING_HOUR, 0, 0, 0);
  if (preset === 'tomorrowMorning') {
    date.setDate(date.getDate() + 1);
    return date;
  }
  const daysToMonday = (8 - date.getDay()) % 7 || 7;
  date.setDate(date.getDate() + daysToMonday);
  return date;
}

/** `YYYY-MM-DDTHH:mm` of a local time, the value of `<input type="datetime-local">`. */
export function toLocalInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The local time a `datetime-local` value names; null for an empty or malformed value. */
export function fromLocalInputValue(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hours, minutes] = match.map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(year, month - 1, day, hours, minutes);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The server's rule, checked before the request so the dialog can say it at once. */
export function isValidSendAt(date: Date, now: Date): boolean {
  const ahead = date.getTime() - now.getTime();
  return ahead > 0 && ahead <= SCHEDULED_MESSAGE_MAX_DAYS_AHEAD * 24 * 60 * 60 * 1000;
}
