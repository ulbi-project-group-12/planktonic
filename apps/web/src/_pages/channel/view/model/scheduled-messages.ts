import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  SCHEDULED_MESSAGE_MAX_DAYS_AHEAD,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
  type ScheduledMessagesChangedEvent,
} from '@app/contracts';
import {
  getScheduledMessagesListQueryKey,
  getSocket,
  registerCatchUp,
  useScheduledMessagesCreate,
  useScheduledMessagesDelete,
  useScheduledMessagesList,
  useScheduledMessagesSendNow,
  useScheduledMessagesUpdate,
} from '@/shared/api';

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
function useInvalidateScheduled(channelId: string) {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({ queryKey: getScheduledMessagesListQueryKey({ channelId }) });
}

export function useScheduleMessage(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  return useScheduledMessagesCreate({ mutation: { onSettled: invalidate } });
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
