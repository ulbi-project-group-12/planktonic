import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_REMOVED_EVENT,
  ChannelRemovedEvent,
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

export interface StandupDayAddress {
  workspaceSlug: string;
  projectKey: string;
  localDate: string;
}

/**
 * Keeps an open standup day live (UL-374): a new, edited or deleted reply in its thread, a lost
 * channel and every `connect` read the day and its thread again. The events only say that something
 * changed: who has answered comes from the api, behind its own access check.
 *
 * One read at a time: what happens during a read costs one more read after it, however many events
 * it was. A read by somebody else (a send, the window's focus) may predate the event, so it is
 * replaced.
 */
export function subscribeToStandupDay(
  { workspaceSlug, projectKey, localDate }: StandupDayAddress,
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const session = getSessionStamp();
  const queryKey = getStandupGetRunQueryKey(workspaceSlug, projectKey, localDate);
  const day = () => queryClient.getQueryData<StandupRunDetail>(queryKey);
  let stopped = false;
  let again = false;
  let reading: Promise<void> | undefined;

  const readAll = async () => {
    do {
      again = false;
      const before = day();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        ...(before?.channelId && before.threadRootId
          ? [
              queryClient.invalidateQueries({
                queryKey: getThreadsListQueryKey(before.channelId, before.threadRootId),
              }),
            ]
          : []),
      ]);
      // React Query joins the first load instead of replacing it, and it may predate the event.
      if (before === undefined && day() !== undefined) again = true;
    } while (again && !stopped && session === getSessionStamp());
    reading = undefined;
  };
  const refresh = (): Promise<void> => {
    if (reading) again = true;
    else reading = readAll();
    return reading;
  };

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
    if (isOurs) void refresh();
  };
  const onChannelRemoved = (payload: unknown) => {
    const parsed = ChannelRemovedEvent.safeParse(payload);
    const channelId = day()?.channelId;
    if (parsed.success && channelId && parsed.data.channelIds.includes(channelId)) void refresh();
  };

  const unregisterCatchUp = registerCatchUp(refresh);
  socket.on(THREAD_REPLY_NEW_EVENT, onReply);
  socket.on(THREAD_REPLY_UPDATED_EVENT, onReply);
  socket.on(THREAD_REPLY_DELETED_EVENT, onReply);
  socket.on(CHANNEL_REMOVED_EVENT, onChannelRemoved);
  return () => {
    stopped = true;
    unregisterCatchUp();
    socket.off(THREAD_REPLY_NEW_EVENT, onReply);
    socket.off(THREAD_REPLY_UPDATED_EVENT, onReply);
    socket.off(THREAD_REPLY_DELETED_EVENT, onReply);
    socket.off(CHANNEL_REMOVED_EVENT, onChannelRemoved);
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
