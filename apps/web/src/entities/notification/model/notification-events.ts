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
  type NotificationReadResponse,
  StandupReminderNotificationPayload,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TaskPullRequestsChangedEvent,
} from '@app/contracts';
import {
  type AppSocket,
  getNotificationGetUnreadCountQueryKey,
  getNotificationListQueryKey,
  getSocket,
  keepUnconfirmedDataOut,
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

/** Changed connections closer together than this share one reread of the list after the first. */
const LIST_RELOAD_PAUSE_MS = 300;

/**
 * Single reads this tab knows of, by notification id: a committed `readAt` never changes, so it is
 * a fact that outlives any older copy of the row. The new and read events of one user can cross: a
 * row may be read from a REST copy on one api replica while its worker's `notification:new` is
 * still crossing the relay to another. A list answer read before the commit is older too. Kept per
 * client, so the event and the answer of this tab's own PATCH share it. A read-all is not
 * remembered: its cutoff does not prove that a row was read (see {@link applyNotificationRead}).
 * The cap is only a memory bound: events cross in milliseconds, never a thousand reads later.
 */
const MAX_REMEMBERED_READS = 1_000;

const knownReads = new WeakMap<QueryClient, Map<string, string>>();

function rememberRead(queryClient: QueryClient, { id, readAt }: NotificationReadResponse): void {
  const reads = knownReads.get(queryClient) ?? new Map<string, string>();
  knownReads.set(queryClient, reads);
  reads.set(id.toLowerCase(), readAt);
  const oldest = reads.keys().next().value;
  if (reads.size > MAX_REMEMBERED_READS && oldest !== undefined) reads.delete(oldest);
}

/** The item with its read mark when this tab knows it was read, otherwise the item itself. */
function withKnownRead(queryClient: QueryClient, item: NotificationItem): NotificationItem {
  if (item.readAt !== null) return item;
  const readAt = knownReads.get(queryClient)?.get(item.id.toLowerCase());
  return readAt === undefined ? item : { ...item, readAt };
}

/**
 * Adds the item to the cached pages where the server lists it: newest id first. Events may arrive
 * out of order. Nothing changes when no page is cached, a page already holds the item, or it is
 * older than every loaded row while more pages exist: then it comes with a page not loaded yet.
 * A read that overtook the item keeps its mark.
 */
function insertNotification(queryClient: QueryClient, item: NotificationItem): void {
  const notification = withKnownRead(queryClient, item);
  queryClient.setQueriesData<InfiniteData<ListNotificationsResponse>>(
    { predicate: isNotificationListQuery },
    (data) => {
      const last = data?.pages.at(-1);
      if (!data || last === undefined) return data;
      const id = notification.id.toLowerCase();
      const isNext = (listed: NotificationItem) => listed.id.toLowerCase() <= id;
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

/** The list with `change` applied to its items; the same object when no item changes. */
function mapItems(
  data: InfiniteData<ListNotificationsResponse>,
  change: (item: NotificationItem) => NotificationItem,
): InfiniteData<ListNotificationsResponse> {
  const pages = data.pages.map((page) => {
    const items = page.items.map(change);
    return page.items.some((item, index) => item !== items[index]) ? { ...page, items } : page;
  });
  return pages.some((page, index) => page !== data.pages[index]) ? { ...data, pages } : data;
}

/**
 * Reloads the unread count: never changed by hand, because a count read after the commit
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
 * `notification:read` (UL-343): the one handler for the event, in every tab, and for the answer of
 * this tab's own PATCH, which covers an event that was lost. Both may come, in any order: nothing
 * here is added or subtracted, so applying a read twice changes nothing. The loaded rows change at
 * once; the badge is the server's count, reread right after the commit, because the list may be
 * older or newer than the cached count and cannot tell whether that count includes the row.
 *
 * A single read is a fact and is remembered. A read-all is applied by its cutoff only until the
 * list is read again, which starts at once: a notification gets its `createdAt` before its
 * transaction commits, so one at or before `upTo` can become visible after the read-all and stay
 * unread. That fresh read also replaces one in flight, which may predate the read-all.
 */
export function applyNotificationRead(queryClient: QueryClient, payload: unknown): void {
  const parsed = NotificationReadEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('notification:read: ignored an invalid payload', parsed.error);
    return;
  }
  const event = parsed.data;
  if ('id' in event) rememberRead(queryClient, event);
  queryClient.setQueriesData<InfiniteData<ListNotificationsResponse>>(
    { predicate: isNotificationListQuery },
    (data) => data && mapItems(data, (item) => withReadMark(item, event)),
  );
  void ('id' in event ? refetchUnreadCount(queryClient) : refetchNotifications(queryClient));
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
    if (!isNotificationListQuery(query)) return;
    if (type === 'removed') held = [];
    if (type !== 'updated' || query.state.fetchStatus !== 'idle') return;
    // The answer itself may predate a single read too: its SQL read ran before the commit, while
    // the read reached this tab first. Repair those rows before the stale answer becomes visible.
    const data = query.state.data as InfiniteData<ListNotificationsResponse> | undefined;
    if (data) {
      const repaired = mapItems(data, (item) => withKnownRead(queryClient, item));
      if (repaired !== data) queryClient.setQueryData(query.queryKey, repaired);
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
  return { hold, stop };
}

/**
 * Reads the open list again after a fact outside the notification stream may have changed what its
 * rows may show. No answer asked before that fact may land afterwards. An observed list is read
 * again by the invalidation, which cancels a reread of cached pages by itself. A first load still
 * in flight is cancelled first: an invalidation would join it instead of replacing it. So is a
 * read of a list nobody observes (a closed center): it is only marked stale, not read again, and
 * its late answer would be taken as fresh (UL-1068). The cancel keeps what was set by hand since.
 */
export function refetchNotificationList(queryClient: QueryClient): Promise<void> {
  return queryClient
    .cancelQueries({
      predicate: (query) =>
        isNotificationListQuery(query) && (query.state.data === undefined || !query.isActive()),
    })
    .then(() => queryClient.invalidateQueries({ predicate: isNotificationListQuery }))
    .then(() => undefined);
}

/** The lost project, named as its task rows name it. */
interface LostProject {
  workspaceSlug: string;
  projectKey: string;
}

/** Whether the row is a standup reminder of this project: its payload is what names it. */
function remindsOf(item: NotificationItem, { workspaceSlug, projectKey }: LostProject): boolean {
  if (item.type !== 'standup_reminder') return false;
  const named = StandupReminderNotificationPayload.pick({
    workspaceSlug: true,
    projectKey: true,
  }).safeParse(item.payload);
  return (
    named.success &&
    named.data.workspaceSlug === workspaceSlug &&
    named.data.projectKey === projectKey
  );
}

/**
 * The row as the server lists it once its source is closed to the reader: a message, a pull request
 * or the project of a standup reminder.
 */
function withoutSource(item: NotificationItem): NotificationItem {
  return {
    ...item,
    entityId: '',
    payload: {},
    groupKey: null,
    actor: null,
    message: null,
    pullRequest: null,
  };
}

/**
 * A pull request row does not say which channel, project or connection decides who sees its
 * repository. So any loss empties all of them, and the reread brings back what is still visible.
 */
function withoutPullRequest(item: NotificationItem): NotificationItem {
  return item.pullRequest ? withoutSource(item) : item;
}

/**
 * Hides at once what the loaded rows name of these channels (lower-case ids), then reads the list
 * again. Not the reread alone: it may fail or be replaced by "load more", and the next live change
 * of the list would show the old names again (UL-1043). Every pull request row is emptied too: a
 * lost channel may be the one that decides who sees the repository (UL-346).
 */
export function dropNotificationsOfChannels(
  queryClient: QueryClient,
  channelIds: readonly string[],
): Promise<void> {
  return hideRows(queryClient, (item) =>
    item.message && channelIds.includes(item.message.channelId.toLowerCase())
      ? withoutSource(item)
      : withoutPullRequest(item),
  );
}

/**
 * The same for the task rows and standup reminders of a project, and for every pull request row; its
 * channels come with `channel:removed`. A workspace admin keeps reading the reminders: the reread
 * brings them back.
 */
export function dropNotificationsOfProject(
  queryClient: QueryClient,
  project: LostProject,
): Promise<void> {
  const { workspaceSlug, projectKey } = project;
  return hideRows(queryClient, (item) => {
    if (item.task?.workspaceSlug === workspaceSlug && item.task.projectKey === projectKey) {
      return { ...item, payload: {}, actor: null, task: null };
    }
    return remindsOf(item, project) ? withoutSource(item) : withoutPullRequest(item);
  });
}

function hideRows(
  queryClient: QueryClient,
  hide: (item: NotificationItem) => NotificationItem,
): Promise<void> {
  changeRows(queryClient, hide);
  return refetchNotificationList(queryClient);
}

function changeRows(
  queryClient: QueryClient,
  change: (item: NotificationItem) => NotificationItem,
): void {
  queryClient.setQueriesData<InfiniteData<ListNotificationsResponse>>(
    { predicate: isNotificationListQuery },
    (data) => data && mapItems(data, change),
  );
}

/** Whether a loaded row, hidden or not, is about a pull request, or a running read may bring one. */
function mayListPullRequests(queryClient: QueryClient): boolean {
  return queryClient
    .getQueryCache()
    .findAll({ predicate: isNotificationListQuery })
    .some(({ state }) => {
      const data = state.data as InfiniteData<ListNotificationsResponse> | undefined;
      return (
        state.fetchStatus !== 'idle' ||
        data?.pages.some(({ items }) => items.some((item) => item.entityType === 'PULL_REQUEST'))
      );
    });
}

/**
 * `task:pull-requests:changed` without task keys (UL-346): a repository was disconnected, or its
 * visibility or notification channel is another one, so the person may have lost the pull requests
 * their rows name, or see them from now on. The rows are emptied at once, as for a lost channel. The
 * first event reads the list again at once. Those that follow within a moment share one more
 * reread: until then no read runs, because its answer may be from before the last change.
 */
function followConnections(queryClient: QueryClient) {
  let pause: ReturnType<typeof setTimeout> | undefined;
  let again = false;
  const reread = () => {
    again = false;
    pause = setTimeout(() => {
      pause = undefined;
      if (again) reread();
    }, LIST_RELOAD_PAUSE_MS);
    void refetchNotificationList(queryClient);
  };
  const onChanged = (payload: unknown) => {
    const parsed = TaskPullRequestsChangedEvent.safeParse(payload);
    if (!parsed.success) {
      console.warn('task:pull-requests:changed: ignored an invalid payload', parsed.error);
      return;
    }
    if (parsed.data.taskKeys !== null || !mayListPullRequests(queryClient)) return;
    changeRows(queryClient, withoutPullRequest);
    if (pause === undefined) {
      reread();
      return;
    }
    again = true;
    void queryClient.cancelQueries({ predicate: isNotificationListQuery });
  };
  return {
    onChanged,
    stop: () => {
      clearTimeout(pause);
    },
  };
}

/**
 * Every connect invalidates the count and the list: events missed while the socket was down are
 * lost (at most once), so only a fresh read knows what came in. The count read is cancelled first,
 * as in {@link refetchUnreadCount}, and the list goes through {@link refetchNotificationList}.
 * Subscribing on a live connection (a remount) runs the catch-up quietly (`runCatchUp`), without
 * the syncing banner.
 */
function refetchNotifications(queryClient: QueryClient): Promise<void> {
  return queryClient
    .cancelQueries({ predicate: isUnreadCountQuery })
    .then(() =>
      Promise.all([
        queryClient.invalidateQueries({ predicate: isUnreadCountQuery }),
        refetchNotificationList(queryClient),
      ]),
    )
    .then(() => undefined);
}

/**
 * One listener per app for the notification events, with their reconnect catch-up (UL-342). Until
 * that catch-up has read the list, the rows from before it are in doubt (UL-1113).
 */
export function subscribeToNotifications(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  const rows = keepUnconfirmedDataOut(queryClient, {
    covers: isNotificationListQuery,
    // A closed center keeps its observer.
    isOnScreen: (query) => query.observers.some(({ options }) => options.meta?.isOnScreen === true),
    reread: () => refetchNotificationList(queryClient),
  });
  const list = holdDuringListRead(queryClient);
  const connections = followConnections(queryClient);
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
  const onRead = (payload: unknown) => {
    applyNotificationRead(queryClient, payload);
  };
  const catchUp = () => {
    rows.doubt();
    return refetchNotifications(queryClient);
  };
  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on('disconnect', rows.unheard);
  socket.on(NOTIFICATION_NEW_EVENT, onNew);
  socket.on(NOTIFICATION_READ_EVENT, onRead);
  socket.on(TASK_PULL_REQUESTS_CHANGED_EVENT, connections.onChanged);
  if (socket.connected) void runCatchUp(catchUp);
  return () => {
    unregisterCatchUp();
    rows.stop();
    list.stop();
    connections.stop();
    clearTimeout(countTimer);
    socket.off('disconnect', rows.unheard);
    socket.off(NOTIFICATION_NEW_EVENT, onNew);
    socket.off(NOTIFICATION_READ_EVENT, onRead);
    socket.off(TASK_PULL_REQUESTS_CHANGED_EVENT, connections.onChanged);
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
