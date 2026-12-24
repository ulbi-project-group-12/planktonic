import { type InfiniteData, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  type NotificationItem,
  NotificationNewEvent,
} from '@app/contracts';
import {
  type AppSocket,
  getNotificationGetUnreadCountQueryKey,
  getNotificationListQueryKey,
  getSocket,
  registerCatchUp,
  runCatchUp,
  sessionStore,
} from '@/shared/api';

function isUnreadCountQuery(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[0] === getNotificationGetUnreadCountQueryKey()[0];
}

function isNotificationListQuery(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[0] === getNotificationListQueryKey()[0];
}

/** Events closer together than this share one read of the unread count. */
const COUNT_RELOAD_DELAY_MS = 300;

/**
 * Adds the item to the cached pages where the server lists it: newest id first. Events may arrive
 * out of order. Nothing changes when no page is cached, a page already holds the item, or it is
 * older than every loaded row while more pages exist: then it comes with a page not loaded yet.
 */
function insertNotification(queryClient: QueryClient, notification: NotificationItem): void {
  queryClient.setQueriesData<InfiniteData<ListNotificationsResponse>>(
    { predicate: isNotificationListQuery },
    (data) => {
      const last = data?.pages.at(-1);
      if (!data || last === undefined) return data;
      const id = notification.id.toLowerCase();
      const isNext = (item: NotificationItem) => item.id.toLowerCase() <= id;
      const target = data.pages.find((page) => page.items.some(isNext));
      if (target === undefined && last.nextCursor !== null) return data;
      const { items } = target ?? last;
      const at = target ? items.findIndex(isNext) : items.length;
      if (items[at]?.id.toLowerCase() === id) return data;
      return {
        pageParams: data.pageParams,
        pages: data.pages.map((page) =>
          page === (target ?? last)
            ? { ...page, items: [...items.slice(0, at), notification, ...items.slice(at)] }
            : page,
        ),
      };
    },
  );
}

/**
 * Reloads the unread count: never incremented by hand, because a count read after the commit
 * already includes the row its event is still carrying, and the event stream is at most once —
 * only the server count is a fact. The in-flight read is cancelled first: it may have read
 * before the commit, and its late answer would overwrite the fresh one.
 */
function refetchUnreadCount(queryClient: QueryClient): Promise<void> {
  return queryClient
    .cancelQueries({ predicate: isUnreadCountQuery })
    .then(() => queryClient.invalidateQueries({ predicate: isUnreadCountQuery }))
    .then(() => undefined);
}

/**
 * `notification:new` (UL-342): the server committed a notification row for this user. The event
 * carries the exact item the REST list returns, so an open center adds it to the loaded pages —
 * deduped by id, because a page loaded after the commit already holds it. A center that never
 * opened has no cached pages and nothing to add to; a load that starts later reads the row.
 * A load already running may have read before the commit: `subscribeToNotifications` adds the
 * returned item again once it settles.
 * The badge count reloads instead of incrementing (see {@link refetchUnreadCount}); notifications
 * are rare, so one extra read per event costs less than the arithmetic that could double-count.
 */
export function applyNotificationNew(
  queryClient: QueryClient,
  payload: unknown,
  reloadCount: () => void = () => void refetchUnreadCount(queryClient),
): NotificationItem | undefined {
  const parsed = NotificationNewEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('notification:new: ignored an invalid payload', parsed.error);
    return undefined;
  }
  const { notification } = parsed.data;
  insertNotification(queryClient, notification);
  reloadCount();
  return notification;
}

/**
 * Keeps the items that arrive while the list is being read (first load, reopen, "load more"): that
 * answer may predate them and replaces the cached pages, so they are added again once it settles.
 * No extra read: the event already carries the item.
 */
function holdDuringListRead(queryClient: QueryClient) {
  const cache = queryClient.getQueryCache();
  let held: NotificationItem[] = [];
  const stop = cache.subscribe(({ type, query }) => {
    if (held.length === 0 || !isNotificationListQuery(query)) return;
    if (type === 'removed') held = [];
    if (type !== 'updated' || query.state.fetchStatus !== 'idle') return;
    // Emptied first: adding an item updates the query and runs this listener again.
    const settled = held;
    held = [];
    for (const notification of settled) insertNotification(queryClient, notification);
  });
  const hold = (notification: NotificationItem) => {
    const reading = cache
      .findAll({ predicate: isNotificationListQuery })
      .some((query) => query.state.fetchStatus !== 'idle');
    if (reading) held.push(notification);
  };
  return { hold, stop };
}

/**
 * Every connect invalidates the count and the list: events missed while the socket was down are
 * lost (at most once), so only a fresh read knows what came in. The count read is cancelled first,
 * as in {@link refetchUnreadCount}, and so is a first load of the list: without data an invalidate
 * would join that older read instead of starting a new one. Subscribing on a live connection (a remount) runs the catch-up
 * quietly (`runCatchUp`), without the syncing banner.
 */
function refetchNotifications(queryClient: QueryClient): Promise<void> {
  return queryClient
    .cancelQueries({
      predicate: (query) =>
        isUnreadCountQuery(query) ||
        (isNotificationListQuery(query) && query.state.data === undefined),
    })
    .then(() =>
      Promise.all([
        queryClient.invalidateQueries({ predicate: isUnreadCountQuery }),
        queryClient.invalidateQueries({ predicate: isNotificationListQuery }),
      ]),
    )
    .then(() => undefined);
}

/** One `notification:new` listener per app, with its reconnect catch-up (UL-342). */
export function subscribeToNotifications(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  const list = holdDuringListRead(queryClient);
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  const reloadCountSoon = () => {
    countTimer ??= setTimeout(() => {
      countTimer = undefined;
      void refetchUnreadCount(queryClient);
    }, COUNT_RELOAD_DELAY_MS);
  };
  const onNew = (payload: unknown) => {
    const notification = applyNotificationNew(queryClient, payload, reloadCountSoon);
    if (notification) list.hold(notification);
  };
  const catchUp = () => refetchNotifications(queryClient);
  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on(NOTIFICATION_NEW_EVENT, onNew);
  if (socket.connected) void runCatchUp(catchUp);
  return () => {
    unregisterCatchUp();
    list.stop();
    clearTimeout(countTimer);
    socket.off(NOTIFICATION_NEW_EVENT, onNew);
  };
}

/** Attached only while somebody is signed in, like the channel access events (UL-184). */
export function useNotificationEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToNotifications(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
