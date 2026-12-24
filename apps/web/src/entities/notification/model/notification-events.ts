import { type InfiniteData, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  NOTIFICATION_READ_EVENT,
  type NotificationItem,
  NotificationNewEvent,
  NotificationReadEvent,
  type NotificationReadEvent as NotificationReadEventPayload,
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

/** The item with the read mark of `event` when the event transitions it, otherwise the item itself. */
function withReadMark(
  item: NotificationItem,
  event: NotificationReadEventPayload,
): NotificationItem {
  if (item.readAt !== null) return item;
  if ('id' in event) {
    return item.id.toLowerCase() === event.id.toLowerCase()
      ? { ...item, readAt: event.readAt }
      : item;
  }
  return Date.parse(item.createdAt) <= Date.parse(event.upTo)
    ? { ...item, readAt: event.upTo }
    : item;
}

/**
 * Applies the read event to the loaded pages and returns the ids it really transitioned. An item
 * already read (or absent) changes nothing: this is what keeps a repeated event from decrementing
 * the badge twice.
 */
function markPagesRead(queryClient: QueryClient, event: NotificationReadEventPayload): Set<string> {
  const changed = new Set<string>();
  queryClient.setQueriesData<InfiniteData<ListNotificationsResponse>>(
    { predicate: isNotificationListQuery },
    (data) => {
      if (!data) return data;
      const pages = data.pages.map((page) => {
        const items = page.items.map((item) => {
          const next = withReadMark(item, event);
          if (next === item) return item;
          changed.add(item.id.toLowerCase());
          return next;
        });
        return page.items.some((item, index) => item !== items[index]) ? { ...page, items } : page;
      });
      return pages.some((page, index) => page !== data.pages[index])
        ? { pageParams: data.pageParams, pages }
        : data;
    },
  );
  return changed;
}

function setUnreadCount(queryClient: QueryClient, unreadCount: number): void {
  queryClient.setQueriesData<{ unreadCount: number }>({ predicate: isUnreadCountQuery }, (data) =>
    data ? { unreadCount: Math.max(0, unreadCount) } : data,
  );
}

function decrementUnreadCount(queryClient: QueryClient): void {
  queryClient.setQueriesData<{ unreadCount: number }>({ predicate: isUnreadCountQuery }, (data) =>
    data ? { unreadCount: Math.max(0, data.unreadCount - 1) } : data,
  );
}

/**
 * How many unread rows a fully loaded list knows about. `undefined` means the cache cannot know
 * the answer: either the center never loaded or older pages are still outside it.
 */
function loadedUnreadCount(
  queryClient: QueryClient,
  heldUnread: readonly NotificationItem[],
): number | undefined {
  const [data] = queryClient
    .getQueriesData<InfiniteData<ListNotificationsResponse>>({ predicate: isNotificationListQuery })
    .map(([, value]) => value);
  if (!data || data.pages.at(-1)?.nextCursor !== null) return undefined;
  const unread = new Set<string>();
  for (const item of data.pages.flatMap((page) => page.items)) {
    if (item.readAt === null) unread.add(item.id.toLowerCase());
  }
  for (const item of heldUnread) unread.add(item.id.toLowerCase());
  return unread.size;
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
 * returned item again once it settles. `applyPriorReads` keeps the mark of a `notification:read`
 * that crossed the other way and arrived before this new event (UL-343).
 * The badge count reloads instead of incrementing (see {@link refetchUnreadCount}); notifications
 * are rare, so one extra read per event costs less than the arithmetic that could double-count.
 */
export function applyNotificationNew(
  queryClient: QueryClient,
  payload: unknown,
  reloadCount: () => void = () => void refetchUnreadCount(queryClient),
  applyPriorReads: (item: NotificationItem) => NotificationItem = (item) => item,
): NotificationItem | undefined {
  const parsed = NotificationNewEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('notification:new: ignored an invalid payload', parsed.error);
    return undefined;
  }
  const notification = applyPriorReads(parsed.data.notification);
  insertNotification(queryClient, notification);
  reloadCount();
  return notification;
}

/**
 * Read facts whose notification has not arrived yet. The new and read events of one user can
 * cross: a row may be read from a REST copy on one api replica while its worker's `notification:new`
 * is still crossing the relay to another. Remembering the fact keeps the late new event read too.
 * The cap is only a memory bound: events cross in milliseconds, never a thousand reads later.
 */
const MAX_REMEMBERED_READS = 1_000;

function createPriorReads() {
  const single = new Map<string, string>();
  let allUpTo: string | undefined;
  const remember = (event: NotificationReadEventPayload): void => {
    if ('id' in event) {
      const id = event.id.toLowerCase();
      if (single.has(id)) return;
      single.set(id, event.readAt);
      const oldest = single.keys().next().value;
      if (single.size > MAX_REMEMBERED_READS && oldest !== undefined) single.delete(oldest);
    } else if (allUpTo === undefined || Date.parse(event.upTo) > Date.parse(allUpTo)) {
      allUpTo = event.upTo;
    }
  };
  const apply = (item: NotificationItem): NotificationItem => {
    if (item.readAt !== null) return item;
    const direct = single.get(item.id.toLowerCase());
    if (direct !== undefined) return { ...item, readAt: direct };
    return allUpTo !== undefined && Date.parse(item.createdAt) <= Date.parse(allUpTo)
      ? { ...item, readAt: allUpTo }
      : item;
  };
  const clear = () => {
    single.clear();
    allUpTo = undefined;
  };
  return { remember, apply, clear };
}

interface HeldNotifications {
  markRead: (event: NotificationReadEventPayload) => Set<string>;
  unread: () => readonly NotificationItem[];
}

const NO_HELD: HeldNotifications = {
  markRead: () => new Set(),
  unread: () => [],
};

/**
 * `notification:read` (UL-343): the one handler every tab uses, including the tab whose click
 * caused it. The list cache changes only when the item was still unread there, so a repeat cannot
 * decrement the badge twice; a read event for a row outside the loaded cache cannot be counted
 * locally and is settled by the count reload. Read-all zeroes the badge immediately, as the click
 * promises, but when the loaded list is complete it keeps the exact count of newer rows: `upTo`
 * must not read away a notification created after the click. The count is still revalidated after
 * either form, because only the server knows rows outside the loaded pages.
 */
export function applyNotificationRead(
  queryClient: QueryClient,
  payload: unknown,
  reloadCount: () => void = () => void refetchUnreadCount(queryClient),
  held: HeldNotifications = NO_HELD,
  rememberPriorRead: (event: NotificationReadEventPayload) => void = () => undefined,
): boolean {
  const parsed = NotificationReadEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('notification:read: ignored an invalid payload', parsed.error);
    return false;
  }
  const event = parsed.data;
  rememberPriorRead(event);
  const changed = new Set([...markPagesRead(queryClient, event), ...held.markRead(event)]);
  if ('id' in event) {
    if (changed.size > 0) decrementUnreadCount(queryClient);
  } else {
    setUnreadCount(queryClient, loadedUnreadCount(queryClient, held.unread()) ?? 0);
  }
  reloadCount();
  return changed.size > 0;
}

/**
 * Keeps the items that arrive while the list is being read (first load, reopen, "load more"): that
 * answer may predate them and replaces the cached pages, so they are added again once it settles.
 * No extra read: the event already carries the item.
 */
function holdDuringListRead(
  queryClient: QueryClient,
  applyPriorReads: (item: NotificationItem) => NotificationItem,
) {
  const cache = queryClient.getQueryCache();
  let held: NotificationItem[] = [];
  const stop = cache.subscribe(({ type, query }) => {
    if (!isNotificationListQuery(query)) return;
    if (type === 'removed') held = [];
    if (type !== 'updated' || query.state.fetchStatus !== 'idle') return;
    // The answer itself may predate a read event too: its SQL read ran before the commit, while
    // the event reached this tab first. Repair those rows before the stale answer becomes visible.
    const data = query.state.data as InfiniteData<ListNotificationsResponse> | undefined;
    if (data) {
      const pages = data.pages.map((page) => {
        const items = page.items.map((item) => applyPriorReads(item));
        return page.items.some((item, index) => item !== items[index]) ? { ...page, items } : page;
      });
      if (pages.some((page, index) => page !== data.pages[index])) {
        queryClient.setQueryData(query.queryKey, { ...data, pages });
      }
    }
    if (held.length === 0) return;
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
  /**
   * The same read event must reach this queue: otherwise a live notification held while a stale
   * REST answer is in flight would be inserted back as unread after the answer settled (UL-343).
   */
  const markRead = (event: NotificationReadEventPayload) => {
    const changed = new Set<string>();
    held = held.map((item) => {
      const next = withReadMark(item, event);
      if (next !== item) changed.add(item.id.toLowerCase());
      return next;
    });
    return changed;
  };
  const unread = () => held.filter((item) => item.readAt === null);
  return { hold, markRead, unread, stop };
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
  const priorReads = createPriorReads();
  const list = holdDuringListRead(queryClient, priorReads.apply);
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  const reloadCountSoon = () => {
    countTimer ??= setTimeout(() => {
      countTimer = undefined;
      void refetchUnreadCount(queryClient);
    }, COUNT_RELOAD_DELAY_MS);
  };
  const onNew = (payload: unknown) => {
    const notification = applyNotificationNew(
      queryClient,
      payload,
      reloadCountSoon,
      priorReads.apply,
    );
    if (notification) list.hold(notification);
  };
  const onRead = (payload: unknown) => {
    applyNotificationRead(queryClient, payload, reloadCountSoon, list, priorReads.remember);
  };
  const catchUp = () => {
    // The fresh reads behind this invalidation already contain every read mark from before the
    // reconnect; keeping them would only grow the replay memory.
    priorReads.clear();
    return refetchNotifications(queryClient);
  };
  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on(NOTIFICATION_NEW_EVENT, onNew);
  socket.on(NOTIFICATION_READ_EVENT, onRead);
  if (socket.connected) void runCatchUp(catchUp);
  return () => {
    unregisterCatchUp();
    list.stop();
    clearTimeout(countTimer);
    socket.off(NOTIFICATION_NEW_EVENT, onNew);
    socket.off(NOTIFICATION_READ_EVENT, onRead);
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
