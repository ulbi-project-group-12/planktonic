import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_REMOVED_EVENT,
  ChannelRemovedEvent,
  PROJECT_REMOVED_EVENT,
  ProjectRemovedEvent,
  STANDUP_SUMMARY_EVENT,
  StandupSummaryEvent,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
} from '@app/contracts';
import {
  type AppSocket,
  getSessionStamp,
  getSocket,
  getStandupGetRunQueryKey,
  getThreadsListQueryKey,
  registerCatchUp,
  type StandupRunDetail,
} from '@/shared/api';
import { dropStandupSummary, rereadStandupSummary, standupSummaryKey } from '@/entities/standup';

export interface StandupDayAddress {
  workspaceSlug: string;
  projectKey: string;
  localDate: string;
}

/** After this long without a read the next event is read at once. */
const QUIET_MS = 5_000;
/** Otherwise a read waits this long, plus a random part of the same length. */
const PAUSE_MS = 1_000;
/** Every page reconnects at once when the server restarts: their reads are spread over this. */
const CATCH_UP_SPREAD_MS = 1_000;

/**
 * Keeps an open standup day live (UL-374): a new, edited or deleted reply in its thread, a lost
 * channel or project, an event of its summary (UL-408) and every `connect` read the day, its thread
 * and its summary again. The events only say that something
 * changed: who has answered comes from the api, behind its own access check.
 *
 * One read at a time, and answers that come one after another share reads: the first is read at
 * once, the ones after it together, one to two seconds later. An event always has a read that
 * starts after it. A read by somebody else (a send, the window's focus) may predate the event, so
 * it is replaced. So does a read from before a `connect`: it confirms nothing (UL-1126), and may hang
 * in the lost connection, so the catch-up does not wait for its end.
 */
export function subscribeToStandupDay(
  { workspaceSlug, projectKey, localDate }: StandupDayAddress,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const session = getSessionStamp();
  const queryKey = getStandupGetRunQueryKey(workspaceSlug, projectKey, localDate);
  const day = () => queryClient.getQueryData<StandupRunDetail>(queryKey);
  const summaryKey = standupSummaryKey(workspaceSlug, projectKey, localDate);
  let stopped = false;
  let reading = false;
  let lastReadAt = -Infinity;
  /** When the next read is due; there is a timer for it unless a read is running. */
  let due: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Catch-ups waiting for the end of a read that starts after them. */
  const waiting: (() => void)[] = [];
  /** Those whose read is running. */
  const served: (() => void)[] = [];
  /** A catch-up waits for the next read, which then gives up whatever is on its way. */
  let isAfresh = false;
  /** The number of the last read: one that it has replaced ends nothing. */
  let last = 0;

  const release = () => {
    for (const resolve of served.splice(0)) resolve();
  };
  const pause = () => PAUSE_MS + Math.random() * PAUSE_MS;

  const read = async () => {
    due = undefined;
    served.push(...waiting.splice(0));
    const givesUp = isAfresh;
    isAfresh = false;
    if (session !== getSessionStamp()) {
      release();
      return;
    }
    reading = true;
    last += 1;
    const own = last;
    const before = day();
    const threadKeys =
      before?.channelId && before.threadRootId
        ? [getThreadsListQueryKey(before.channelId, before.threadRootId)]
        : [];
    if (givesUp) {
      // `invalidate` alone joins a first load.
      const keys = [queryKey, ...threadKeys];
      await Promise.all(keys.map((key) => queryClient.cancelQueries({ queryKey: key })));
      if (own !== last) return;
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey }),
      // An edited or deleted answer takes the summary with it, without an event of its own.
      rereadStandupSummary(queryClient, summaryKey),
      ...threadKeys.map((key) => queryClient.invalidateQueries({ queryKey: key })),
    ]);
    if (own !== last) return;
    reading = false;
    lastReadAt = Date.now();
    // React Query joins the first load instead of replacing it, and it may predate the event: one
    // more read follows. A catch-up waits for that one, and the "syncing" banner with it, so it
    // comes without the pause: the catch-up was spread before its first read.
    if (!stopped && !givesUp && before === undefined && day() !== undefined) {
      waiting.push(...served.splice(0));
      readIn(waiting.length > 0 ? 0 : pause());
    } else {
      release();
      plan();
    }
  };
  /** Starts the timer of the read that is due, if any. */
  const plan = () => {
    clearTimeout(timer);
    if (stopped || (reading && !isAfresh) || due === undefined) return;
    const delay = due - Date.now();
    if (delay <= 0) void read();
    else timer = setTimeout(() => void read(), delay);
  };
  /** Asks for a read in `delay` ms, or earlier if one is due by then. */
  const readIn = (delay: number) => {
    due = Math.min(due ?? Infinity, Date.now() + delay);
    plan();
  };
  const readSoon = () => {
    readIn(reading || Date.now() - lastReadAt < QUIET_MS ? pause() : 0);
  };
  const catchUp = () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      isAfresh = true;
      readIn(Math.random() * CATCH_UP_SPREAD_MS);
    });

  const onReply = (payload: unknown) => {
    // `thread:reply:new` carries the reply too, and only its thread matters here.
    const parsed = ThreadReplyChangedEvent.safeParse(payload);
    if (!parsed.success) return;
    const { channelId, parentId } = parsed.data.reply;
    const shown = day();
    // While the day loads, its thread is not known yet: the reply may be one of it.
    const isOurs = shown
      ? shown.channelId === channelId && shown.threadRootId === parentId
      : queryClient.getQueryState(queryKey)?.fetchStatus === 'fetching';
    if (isOurs) readSoon();
  };
  const onChannelRemoved = (payload: unknown) => {
    const parsed = ChannelRemovedEvent.safeParse(payload);
    const channelId = day()?.channelId;
    // At once: names the reader may no longer see are on screen.
    if (!parsed.success || !channelId || !parsed.data.channelIds.includes(channelId)) return;
    void dropStandupSummary(queryClient, summaryKey);
    readIn(0);
  };
  const onProjectRemoved = (payload: unknown) => {
    const parsed = ProjectRemovedEvent.safeParse(payload);
    if (!parsed.success) return;
    const { workspaceSlug: slug, projectKey: key } = parsed.data;
    if (slug !== workspaceSlug || key !== projectKey) return;
    void dropStandupSummary(queryClient, summaryKey);
    readIn(0);
  };
  const onSummary = (payload: unknown) => {
    const parsed = StandupSummaryEvent.safeParse(payload);
    // The event names its project by id, which the page does not have: the date has to match.
    if (parsed.success && parsed.data.localDate === localDate) readSoon();
  };

  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on(THREAD_REPLY_NEW_EVENT, onReply);
  socket.on(THREAD_REPLY_UPDATED_EVENT, onReply);
  socket.on(THREAD_REPLY_DELETED_EVENT, onReply);
  socket.on(CHANNEL_REMOVED_EVENT, onChannelRemoved);
  socket.on(PROJECT_REMOVED_EVENT, onProjectRemoved);
  socket.on(STANDUP_SUMMARY_EVENT, onSummary);
  return () => {
    stopped = true;
    clearTimeout(timer);
    served.push(...waiting.splice(0));
    release();
    unregisterCatchUp();
    socket.off(THREAD_REPLY_NEW_EVENT, onReply);
    socket.off(THREAD_REPLY_UPDATED_EVENT, onReply);
    socket.off(THREAD_REPLY_DELETED_EVENT, onReply);
    socket.off(CHANNEL_REMOVED_EVENT, onChannelRemoved);
    socket.off(PROJECT_REMOVED_EVENT, onProjectRemoved);
    socket.off(STANDUP_SUMMARY_EVENT, onSummary);
  };
}

/** Subscribes the open day to live updates while the page is mounted. */
export function useLiveStandupDay({ workspaceSlug, projectKey, localDate }: StandupDayAddress) {
  const queryClient = useQueryClient();
  useEffect(
    () => subscribeToStandupDay({ workspaceSlug, projectKey, localDate }, queryClient, getSocket()),
    [workspaceSlug, projectKey, localDate, queryClient],
  );
}
