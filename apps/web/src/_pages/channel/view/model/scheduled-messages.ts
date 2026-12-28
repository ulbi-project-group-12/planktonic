import { useEffect, useState } from 'react';
import { type InfiniteData, type QueryClient, useQueryClient } from '@tanstack/react-query';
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
  type MessagesList200,
  registerCatchUp,
  RequestTimeoutError,
  scheduledMessagesCreate,
  type ScheduledMessagesList200,
  scheduledMessagesList,
  useAuthMe,
  useScheduledMessagesCreate,
  useScheduledMessagesDelete,
  useScheduledMessagesList,
  useScheduledMessagesSendNow,
  useScheduledMessagesUpdate,
} from '@/shared/api';
import { notePublishedKeys, type ScheduleAttempt } from './composer-drafts';
import { messagesQueryKey } from './messages';
import { classifySendError, keyOf, OfflineError } from './outgoing-messages';

/** How long a check of a scheduling whose answer was lost may take. */
const CHECK_TIMEOUT_MS = 5_000;
/** The same for the look at the list before an edit is saved: the author waits for it with the text. */
const SAVE_CHECK_TIMEOUT_MS = 2_000;
const SCHEDULE_TIMEOUT_MS = 30_000;

/**
 * Ends the wait for `request` after `limitMs`, whatever it waits for. The limit of `apiFetch` covers
 * each attempt but not the token refresh between them, and that may wait for another tab without an
 * end; the draft can be neither sent nor scheduled until then. An abandoned request sends nothing
 * more: its signal is aborted.
 */
async function withinTime<T>(
  limitMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeout = new RequestTimeoutError();
      reject(timeout);
      controller.abort(timeout);
    }, limitMs);
  });
  try {
    return await Promise.race([request(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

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

/**
 * Notes the keys of the user's own messages in the channel's feed (`useIsKeyPublished`). A scheduled
 * message with such a key never goes out any more: it was stored after an ordinary send had used the
 * key (UL-1039), or has just been sent and leaves the list.
 */
export function useNotePublishedKeys(channelId: string): void {
  const queryClient = useQueryClient();
  const userId = useAuthMe().data?.id;
  useEffect(() => {
    if (userId === undefined) return undefined;
    let seen: InfiniteData<MessagesList200> | undefined;
    const note = () => {
      const feed = queryClient.getQueryData<InfiniteData<MessagesList200>>(
        messagesQueryKey(channelId),
      );
      if (feed === seen) return;
      seen = feed;
      const own = (feed?.pages ?? [])
        .flatMap((page) => page.messages)
        .filter((message) => message.authorId === userId);
      notePublishedKeys(
        channelId,
        own.map((message) => message.clientMsgId),
      );
    };
    note();
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated') note();
    });
  }, [channelId, queryClient, userId]);
}

/**
 * Whether a scheduled message whose key is out (`isOut`) is really left over. One that has just been
 * sent looks the same between its `message:new` and the next list. So the list is read again, and the
 * row counts only once a read asked for after the message has come back with it still there.
 */
export function useIsLeftOver(channelId: string, isOut: boolean): boolean {
  const queryClient = useQueryClient();
  const [readAgain, setReadAgain] = useState(false);

  useEffect(() => {
    if (!isOut) return undefined;
    const queryKey = getScheduledMessagesListQueryKey({ channelId });
    const reads = () => queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
    const before = reads();
    // Not the promise of the read below: if that one fails, the next good one counts.
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && reads() > before) setReadAgain(true);
    });
    // Drops a read that is under way: it may have been asked for before the message.
    void queryClient.invalidateQueries({ queryKey });
    return () => {
      unsubscribe();
      setReadAgain(false);
    };
  }, [channelId, isOut, queryClient]);

  return isOut && readAgain;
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
        return withinTime(SCHEDULE_TIMEOUT_MS, (signal) =>
          scheduledMessagesCreate(id, data, { signal }),
        );
      },
      // Not awaited: the author hears the outcome without waiting for the list.
      onSettled: () => {
        void invalidate();
      },
    },
  });
}

/**
 * Whether a failed scheduling may be stored all the same (UL-1039), now or later. A lost answer always
 * leaves that open. After an earlier lost one (`inDoubt`) a refusal says nothing about the earlier
 * request, a "not stored, and this time is past" included: that request may still arrive. Only a key
 * taken in another channel excludes it.
 */
export function mayBeScheduled(error: unknown, inDoubt: boolean): boolean {
  if (classifySendError(error).outcomeUnknown) return true;
  return inDoubt && getApiErrorCode(error)?.code !== 'message.client_msg_id_reused';
}

type ScheduledList = readonly ScheduledMessageResponse[];

/**
 * The channel's lists that tell what is stored now: one read for this, and the one on screen when it
 * has come during that read, for either may be the newer, or when that read failed or took too long.
 */
export async function readScheduledNow(
  queryClient: QueryClient,
  channelId: string,
): Promise<ScheduledList[]> {
  const queryKey = getScheduledMessagesListQueryKey({ channelId });
  const updates = () => queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
  const before = updates();
  const read = await withinTime(SAVE_CHECK_TIMEOUT_MS, (signal) =>
    scheduledMessagesList({ channelId }, { signal }),
  ).catch(() => null);
  const isOnScreenNewer = read === null || updates() !== before;
  const onScreen = isOnScreenNewer
    ? queryClient.getQueryData<ScheduledMessagesList200>(queryKey)
    : undefined;
  return [onScreen, read].flatMap((list) => (list ? [list.scheduledMessages] : []));
}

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
    const list = await withinTime(CHECK_TIMEOUT_MS, (signal) =>
      scheduledMessagesList({ channelId }, { signal }),
    );
    return list.scheduledMessages.find((item) => keyOf(item.clientMsgId) === keyOf(clientMsgId));
  } catch {
    return undefined;
  }
}

/**
 * Asks the server what it has under the key of a scheduling, a message already sent included;
 * `undefined` when it has nothing yet: a request on its way may still store it. Throws when there is
 * no clear answer.
 *
 * This is the create request with a time in the past. It can store nothing: a stored key gives its
 * row back whatever the time says, and a new one with a past time is refused.
 */
export async function askForScheduled(
  channelId: string,
  { clientMsgId, requests }: ScheduleAttempt,
): Promise<ScheduledMessageResponse | undefined> {
  try {
    return await withinTime(CHECK_TIMEOUT_MS, (signal) =>
      scheduledMessagesCreate(
        channelId,
        { clientMsgId, body: requests[0]?.body ?? '-', sendAt: new Date(0).toISOString() },
        { signal },
      ),
    );
  } catch (error) {
    if (getApiErrorCode(error)?.code === 'scheduled_message.send_at_invalid') return undefined;
    throw error;
  }
}

export function useUpdateScheduledMessage(channelId: string) {
  const invalidate = useInvalidateScheduled(channelId);
  // As `useScheduleMessage`: a paused one would go out behind the author's back.
  return useScheduledMessagesUpdate({
    mutation: { networkMode: 'always', onSettled: invalidate },
  });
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
