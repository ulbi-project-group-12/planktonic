import { InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  NOTIFICATION_READ_EVENT,
  type NotificationItem,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
} from '@app/contracts';
import {
  type AppSocket,
  createQueryClient,
  getNotificationGetUnreadCountQueryKey,
  getNotificationListQueryKey,
} from '@/shared/api';
import {
  applyNotificationNew,
  applyNotificationRead,
  dropNotificationsOfChannels,
  dropNotificationsOfProject,
  refetchNotificationList,
  subscribeToNotifications,
} from './notification-events';

const connectionMocks = vi.hoisted(() => {
  const tasks = new Set<() => Promise<void>>();
  return {
    tasks,
    registerCatchUp: vi.fn((task: () => Promise<void>) => {
      tasks.add(task);
      return () => {
        tasks.delete(task);
      };
    }),
    runCatchUp: vi.fn<(task: () => Promise<void>) => Promise<void>>((task) => task()),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    registerCatchUp: connectionMocks.registerCatchUp,
    runCatchUp: connectionMocks.runCatchUp,
  };
});

const ANN = '019a8f00-0000-7000-8000-00000000000a';
const CHANNEL = '019a8f00-0000-7000-8000-00000000000b';
const MESSAGE = '019a8f00-0000-7000-8000-00000000000c';

function mention(id: string, overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: MESSAGE,
    payload: {
      channelId: CHANNEL,
      messageId: MESSAGE,
      parentId: null,
      authorId: ANN,
      kind: 'USER',
    },
    groupKey: null,
    createdAt: new Date().toISOString(),
    readAt: null,
    actor: { id: ANN, name: 'Ann' },
    message: {
      id: MESSAGE,
      channelId: CHANNEL,
      parentId: null,
      deleted: false,
      channel: { type: 'PUBLIC', name: 'general', workspaceSlug: 'team' },
    },
    task: null,
    pullRequest: null,
    ...overrides,
  };
}

function fakeSocket(connected = false) {
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const socket = {
    connected,
    on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    }),
    off: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      listeners.get(event)?.delete(listener);
    }),
  } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  return { socket, emit, count };
}

function page(items: NotificationItem[]): ListNotificationsResponse {
  return { items, nextCursor: null };
}

function seededList(queryClient: ReturnType<typeof createQueryClient>, items: NotificationItem[]) {
  const key = getNotificationListQueryKey();
  queryClient.setQueryData(key, { pages: [page(items)], pageParams: [undefined] });
  return key;
}

function listedIds(queryClient: ReturnType<typeof createQueryClient>): string[] {
  const data = queryClient.getQueryData<{ pages: ListNotificationsResponse[] }>(
    getNotificationListQueryKey(),
  );
  return data?.pages.flatMap((p) => p.items.map((item) => item.id)) ?? [];
}

afterEach(() => {
  connectionMocks.tasks.clear();
  vi.clearAllMocks();
});

describe('applyNotificationNew', () => {
  it('prepends the item to the cached first page of the list', () => {
    const queryClient = createQueryClient({ retry: false });
    const older = mention('019a8f00-0000-7000-8000-0000000000a1');
    seededList(queryClient, [older]);
    const fresh = mention('019a8f00-0000-7000-8000-0000000000a2');

    applyNotificationNew(queryClient, { notification: fresh });

    expect(listedIds(queryClient)).toEqual([fresh.id, older.id]);
  });

  it('lists the event of a worker that does not know `task` yet (UL-345)', () => {
    const queryClient = createQueryClient({ retry: false });
    seededList(queryClient, []);
    const { task, ...old } = mention('019a8f00-0000-7000-8000-0000000000a2');
    expect(task).toBeNull();

    expect(applyNotificationNew(queryClient, { notification: old })).toEqual({
      ...old,
      task: null,
      pullRequest: null,
    });
    expect(listedIds(queryClient)).toEqual([old.id]);
  });

  it('does not duplicate an item a page already holds', () => {
    const queryClient = createQueryClient({ retry: false });
    const fresh = mention('019a8f00-0000-7000-8000-0000000000a2');
    // The page was read after the commit but before the event arrived: it already lists the row.
    seededList(queryClient, [fresh]);

    applyNotificationNew(queryClient, { notification: fresh });

    expect(listedIds(queryClient)).toEqual([fresh.id]);
  });

  it('orders by id like the server, whatever order the events come in', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b, c, d] = ['a1', 'a2', 'a3', 'a4'].map((end) =>
      mention(`019a8f00-0000-7000-8000-0000000000${end}`),
    ) as [NotificationItem, NotificationItem, NotificationItem, NotificationItem];
    seededList(queryClient, []);

    for (const notification of [c, a, d, b]) applyNotificationNew(queryClient, { notification });

    expect(listedIds(queryClient)).toEqual([d.id, c.id, b.id, a.id]);
  });

  it('puts a late item into the page it belongs to, or leaves it to a page not loaded yet', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b, c, d, e] = ['a1', 'a2', 'a3', 'a4', 'a5'].map((end) =>
      mention(`019a8f00-0000-7000-8000-0000000000${end}`),
    ) as [NotificationItem, NotificationItem, NotificationItem, NotificationItem, NotificationItem];
    const key = getNotificationListQueryKey();
    queryClient.setQueryData(key, {
      pages: [
        { items: [e], nextCursor: e.id },
        { items: [d, b], nextCursor: b.id },
      ],
      pageParams: [undefined, e.id],
    });

    applyNotificationNew(queryClient, { notification: c });
    applyNotificationNew(queryClient, { notification: a });

    expect(queryClient.getQueryData(key)).toEqual({
      pages: [
        { items: [e], nextCursor: e.id },
        { items: [d, c, b], nextCursor: b.id },
      ],
      pageParams: [undefined, e.id],
    });
  });

  it('leaves an empty cache alone: the first real load reads the row anyway', () => {
    const queryClient = createQueryClient({ retry: false });

    applyNotificationNew(queryClient, {
      notification: mention('019a8f00-0000-7000-8000-0000000000a2'),
    });

    expect(queryClient.getQueryData(getNotificationListQueryKey())).toBeUndefined();
  });

  it('ignores an invalid payload', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    seededList(queryClient, []);

    applyNotificationNew(queryClient, { notification: { id: 'not-a-uuid' } });

    expect(listedIds(queryClient)).toEqual([]);
  });

  it('invalidates the unread count instead of incrementing it', async () => {
    const queryClient = createQueryClient({ retry: false });
    const key = getNotificationGetUnreadCountQueryKey();
    queryClient.setQueryData(key, { unreadCount: 2 });

    applyNotificationNew(queryClient, {
      notification: mention('019a8f00-0000-7000-8000-0000000000a2'),
    });

    expect(queryClient.getQueryData(key)).toEqual({ unreadCount: 2 });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });
});

describe('subscribeToNotifications', () => {
  it('applies notification:new while subscribed and stops after the unsubscribe', () => {
    const queryClient = createQueryClient({ retry: false });
    seededList(queryClient, []);
    const { socket, emit, count } = fakeSocket();
    const fresh = mention('019a8f00-0000-7000-8000-0000000000a2');

    const unsubscribe = subscribeToNotifications(queryClient, socket);
    emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    expect(listedIds(queryClient)).toEqual([fresh.id]);

    unsubscribe();
    expect(count()).toBe(0);
    expect(connectionMocks.tasks.size).toBe(0);
  });

  it('replaces the count of a read in flight, which may predate the commit', async () => {
    const queryClient = createQueryClient({ retry: false });
    const key = getNotificationGetUnreadCountQueryKey();
    const responses = [
      // The first load read before the commit and is still running when the event's read starts.
      new Promise<{ unreadCount: number }>((resolve) => {
        setTimeout(() => {
          resolve({ unreadCount: 2 });
        }, 400);
      }),
      Promise.resolve({ unreadCount: 3 }),
    ];
    const queryFn = vi.fn(() => responses.shift()!);
    const { socket, emit } = fakeSocket();
    subscribeToNotifications(queryClient, socket);

    const observer = new QueryObserver(queryClient, { queryKey: key, queryFn });
    const unobserve = observer.subscribe(() => undefined);
    expect(queryClient.isFetching({ queryKey: key })).toBe(1);
    emit(NOTIFICATION_NEW_EVENT, { notification: mention('019a8f00-0000-7000-8000-0000000000a2') });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData<{ unreadCount: number }>(key)?.unreadCount).toBe(3);
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
    unobserve();
  });

  it('reads the count once for a burst of events, and not after the unsubscribe', async () => {
    vi.useFakeTimers();
    try {
      const queryClient = createQueryClient({ retry: false });
      const queryFn = vi.fn().mockResolvedValue({ unreadCount: 2 });
      const observer = new QueryObserver(queryClient, {
        queryKey: getNotificationGetUnreadCountQueryKey(),
        queryFn,
      });
      const unobserve = observer.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      queryFn.mockClear();
      const { socket, emit } = fakeSocket();
      const unsubscribe = subscribeToNotifications(queryClient, socket);
      const notification = mention('019a8f00-0000-7000-8000-0000000000a2');

      for (let i = 0; i < 50; i += 1) emit(NOTIFICATION_NEW_EVENT, { notification });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queryFn).toHaveBeenCalledOnce();

      emit(NOTIFICATION_NEW_EVENT, { notification });
      unsubscribe();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queryFn).toHaveBeenCalledOnce();
      unobserve();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the count and the list on connect, since events may have been missed', async () => {
    const queryClient = createQueryClient({ retry: false });
    const countKey = getNotificationGetUnreadCountQueryKey();
    queryClient.setQueryData(countKey, { unreadCount: 2 });
    const listKey = seededList(queryClient, []);
    const { socket } = fakeSocket();
    subscribeToNotifications(queryClient, socket);

    await [...connectionMocks.tasks][0]!();

    expect(queryClient.getQueryState(countKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
  });

  it('reloads quietly when it subscribes on a live connection', () => {
    const queryClient = createQueryClient({ retry: false });
    const { socket } = fakeSocket(true);

    subscribeToNotifications(queryClient, socket);

    expect(connectionMocks.runCatchUp).toHaveBeenCalledOnce();
  });
});

/** An open center whose reads the test answers by hand, in the order they were asked. */
function openCenter() {
  const queryClient = createQueryClient({ retry: false });
  const answers: ((page: ListNotificationsResponse) => void)[] = [];
  const queryFn = vi.fn(
    () =>
      new Promise<ListNotificationsResponse>((resolve) => {
        answers.push(resolve);
      }),
  );
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: getNotificationListQueryKey(),
    queryFn,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ListNotificationsResponse) => last.nextCursor ?? undefined,
  });
  const { socket, emit } = fakeSocket();
  const unsubscribe = subscribeToNotifications(queryClient, socket);
  const close = observer.subscribe(() => undefined);
  const settled = () =>
    vi.waitFor(() => {
      expect(queryClient.isFetching({ queryKey: getNotificationListQueryKey() })).toBe(0);
    });
  const answer = async (response: ListNotificationsResponse) => {
    await vi.waitFor(() => {
      expect(answers).not.toHaveLength(0);
    });
    answers.shift()!(response);
  };
  return { queryClient, observer, queryFn, answers, emit, answer, settled, unsubscribe, close };
}

describe('refetchNotificationList (UL-1043)', () => {
  function accessLossRows() {
    const visible = mention('019a8f00-0000-7000-8000-0000000000b1');
    const hidden = { entityId: '', payload: {}, groupKey: null, actor: null, message: null };
    return { visible, hidden: { ...visible, ...hidden } };
  }

  it('replaces the first load still in flight, whose answer may predate the access loss', async () => {
    const center = openCenter();
    const { visible, hidden } = accessLossRows();
    const stale = center.answers.shift()!;

    const reread = refetchNotificationList(center.queryClient);
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(2);
    });
    stale(page([visible]));
    await center.answer(page([hidden]));
    await reread;
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([hidden]);
    center.close();
    center.unsubscribe();
  });

  it('replaces a reread with data still in flight, whose answer may predate the access loss', async () => {
    const center = openCenter();
    const { visible, hidden } = accessLossRows();
    await center.answer(page([visible]));
    await center.settled();

    void center.observer.refetch();
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(2);
    });
    const stale = center.answers.shift()!;
    const reread = refetchNotificationList(center.queryClient);
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(3);
    });
    stale(page([visible]));
    await center.answer(page([hidden]));
    await reread;
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([hidden]);
    expect(center.queryFn).toHaveBeenCalledTimes(3);
    center.close();
    center.unsubscribe();
  });

  it('replaces a next-page read still in flight, whose answer may predate the access loss', async () => {
    const center = openCenter();
    const { visible, hidden } = accessLossRows();
    const oldest = mention('019a8f00-0000-7000-8000-0000000000b0');
    await center.answer({ items: [visible], nextCursor: visible.id });
    await center.settled();

    void center.observer.fetchNextPage();
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(2);
    });
    const staleNextPage = center.answers.shift()!;
    const reread = refetchNotificationList(center.queryClient);
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(3);
    });
    staleNextPage({ items: [oldest], nextCursor: null });
    await center.answer(page([hidden]));
    await reread;
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([hidden]);
    expect(center.queryFn).toHaveBeenCalledTimes(3);
    center.close();
    center.unsubscribe();
  });
});

describe('notification:new while the list is being read', () => {
  const older = mention('019a8f00-0000-7000-8000-0000000000a1');
  const oldest = mention('019a8f00-0000-7000-8000-0000000000a0');
  const fresh = mention('019a8f00-0000-7000-8000-0000000000a2');
  const fresher = mention('019a8f00-0000-7000-8000-0000000000a3');

  it('keeps the items when the first load answers with a page read before them', async () => {
    const center = openCenter();

    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresher });
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    await center.answer(page([older]));
    await center.settled();

    expect(listedIds(center.queryClient)).toEqual([fresher.id, fresh.id, older.id]);
    // No extra read, however many events came in.
    expect(center.queryFn).toHaveBeenCalledOnce();
    center.close();
    center.unsubscribe();
  });

  it('keeps the item when the reread of a reopened center answers with an older page', async () => {
    const center = openCenter();
    await center.answer(page([older]));
    await center.settled();

    void center.observer.refetch();
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    expect(listedIds(center.queryClient)).toEqual([fresh.id, older.id]);
    await center.answer(page([older]));
    await center.settled();

    expect(listedIds(center.queryClient)).toEqual([fresh.id, older.id]);

    // Held for that one read only: a later read is the truth again.
    void center.observer.refetch();
    await center.answer(page([older]));
    await center.settled();
    expect(listedIds(center.queryClient)).toEqual([older.id]);
    center.close();
    center.unsubscribe();
  });

  it('keeps the item and every page when it arrives during "load more"', async () => {
    const center = openCenter();
    await center.answer({ items: [older], nextCursor: older.id });
    await center.settled();

    void center.observer.fetchNextPage();
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    await center.answer(page([oldest]));
    await center.settled();

    expect(listedIds(center.queryClient)).toEqual([fresh.id, older.id, oldest.id]);
    expect(center.queryFn).toHaveBeenCalledTimes(2);
    center.close();
    center.unsubscribe();
  });

  it('reads again on reconnect when the first load is still running', async () => {
    const center = openCenter();
    // Read before the commit; the event was lost while the socket was down.
    const stale = center.answers.shift()!;

    const caughtUp = [...connectionMocks.tasks][0]!();
    await vi.waitFor(() => {
      expect(center.queryFn).toHaveBeenCalledTimes(2);
    });
    stale(page([older]));
    // Still loading, not an error or an empty list.
    expect(center.observer.getCurrentResult()).toMatchObject({
      status: 'pending',
      isFetching: true,
    });
    await center.answer(page([fresh, older]));
    await caughtUp;

    expect(center.observer.getCurrentResult().status).toBe('success');
    expect(listedIds(center.queryClient)).toEqual([fresh.id, older.id]);
    center.close();
    center.unsubscribe();
  });

  it('keeps a single read mark when notification:read overtakes notification:new', async () => {
    const center = openCenter();
    const readAt = '2026-12-21T10:00:00.000Z';

    center.emit(NOTIFICATION_READ_EVENT, { id: fresh.id, readAt });
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    await center.answer(page([older]));
    await center.settled();

    expect(listedItems(center.queryClient).find((item) => item.id === fresh.id)?.readAt).toBe(
      readAt,
    );
    center.close();
    center.unsubscribe();
  });

  it('shows that late item read at once, not only after a reread in flight settles', async () => {
    const center = openCenter();
    await center.answer(page([older]));
    await center.settled();
    const readAt = '2026-12-21T10:00:00.000Z';

    void center.observer.refetch();
    center.emit(NOTIFICATION_READ_EVENT, { id: fresh.id, readAt });
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });

    expect(listedItems(center.queryClient)).toEqual([{ ...fresh, readAt }, older]);
    center.close();
    center.unsubscribe();
  });

  it('settles a row read by a read-all that overtook its notification:new', async () => {
    const center = openCenter();
    await center.answer(page([older]));
    await center.settled();
    const upTo = '2026-12-21T10:00:00.000Z';
    const read = mention('019a8f00-0000-7000-8000-0000000000a4', {
      createdAt: '2026-12-21T09:59:59.000Z',
    });

    center.emit(NOTIFICATION_READ_EVENT, { all: true, upTo });
    center.emit(NOTIFICATION_NEW_EVENT, { notification: read });
    await center.answer(page([{ ...read, readAt: upTo }]));
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([{ ...read, readAt: upTo }]);
    center.close();
    center.unsubscribe();
  });

  it('does not duplicate an item the answer already holds', async () => {
    const center = openCenter();

    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    await center.answer(page([fresh, older]));
    await center.settled();

    expect(listedIds(center.queryClient)).toEqual([fresh.id, older.id]);
    center.close();
    center.unsubscribe();
  });

  it('adds nothing after the unsubscribe (sign-out)', async () => {
    const center = openCenter();
    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });

    center.unsubscribe();
    expect(center.queryClient.getQueryCache().hasListeners()).toBe(false);
    await center.answer(page([older]));
    await center.settled();

    expect(listedIds(center.queryClient)).toEqual([older.id]);
    center.close();
  });
});

function unreadCount(queryClient: ReturnType<typeof createQueryClient>): number | undefined {
  return queryClient.getQueryData<{ unreadCount: number }>(getNotificationGetUnreadCountQueryKey())
    ?.unreadCount;
}

function listedItems(queryClient: ReturnType<typeof createQueryClient>): NotificationItem[] {
  const data = queryClient.getQueryData<{ pages: ListNotificationsResponse[] }>(
    getNotificationListQueryKey(),
  );
  return data?.pages.flatMap((p) => p.items) ?? [];
}

/** The badge's query against a server whose count the test sets; keeps every value it showed. */
function watchedCount(queryClient: ReturnType<typeof createQueryClient>, unreadCount: number) {
  const server = { unreadCount };
  const shown: number[] = [];
  const queryFn = vi.fn(() => Promise.resolve({ unreadCount: server.unreadCount }));
  const observer = new QueryObserver(queryClient, {
    queryKey: getNotificationGetUnreadCountQueryKey(),
    queryFn,
  });
  const close = observer.subscribe(({ data }) => {
    if (data && data.unreadCount !== shown.at(-1)) shown.push(data.unreadCount);
  });
  const reads = (times: number) =>
    vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(times);
      expect(queryClient.isFetching({ queryKey: getNotificationGetUnreadCountQueryKey() })).toBe(0);
    });
  return { server, shown, reads, close };
}

describe('hiding the loaded rows after lost access (UL-1043)', () => {
  function cached(items: NotificationItem[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getNotificationListQueryKey(), {
      pages: [{ items, nextCursor: null }],
      pageParams: [undefined],
    });
    return queryClient;
  }

  it('keeps nothing of the channel, the message or the people in a hidden row (UL-884)', async () => {
    const row = mention('019a8f00-0000-7000-8000-000000000041', {
      actor: { id: ANN, name: 'Ann' },
    });
    const digest = mention('019a8f00-0000-7000-8000-000000000044', {
      type: 'thread_replies',
      payload: { channelId: CHANNEL, rootMessageId: MESSAGE, count: 3, authorIds: [ANN] },
      groupKey: `thread:${MESSAGE}`,
    });
    const queryClient = cached([row, digest]);

    await dropNotificationsOfChannels(queryClient, [CHANNEL]);

    // As the server lists them.
    const hidden = { entityId: '', payload: {}, groupKey: null, actor: null, message: null };
    expect(listedItems(queryClient)).toStrictEqual([
      { ...row, ...hidden },
      { ...digest, ...hidden },
    ]);
  });

  it('blanks the standup reminders of the lost project only, at once (UL-1068)', async () => {
    const reminder = (id: string, workspaceSlug: string, projectKey: string) =>
      mention(id, {
        type: 'standup_reminder',
        entityType: 'STANDUP_RUN',
        entityId: ANN,
        payload: { runId: ANN, workspaceSlug, projectKey },
        message: null,
      });
    const lost = reminder('019a8f00-0000-7000-8000-000000000045', 'team', 'WEB');
    const kept = [
      reminder('019a8f00-0000-7000-8000-000000000046', 'other-team', 'WEB'),
      reminder('019a8f00-0000-7000-8000-000000000047', 'team', 'API'),
    ];
    const queryClient = cached([lost, ...kept]);
    // An open center of a workspace admin: the server still names the project to them.
    const queryFn = vi.fn().mockResolvedValue({
      pages: [{ items: [lost, ...kept], nextCursor: null }],
      pageParams: [undefined],
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: getNotificationListQueryKey(),
      queryFn,
      staleTime: Infinity,
    });
    const unobserve = observer.subscribe(() => undefined);

    const reread = dropNotificationsOfProject(queryClient, {
      workspaceSlug: 'team',
      projectKey: 'WEB',
    });

    expect(listedItems(queryClient)).toStrictEqual([
      { ...lost, entityId: '', payload: {}, groupKey: null, actor: null },
      ...kept,
    ]);
    await reread;

    expect(queryFn).toHaveBeenCalledOnce();
    expect(listedItems(queryClient)).toStrictEqual([lost, ...kept]);
    unobserve();
  });

  it.each([
    [
      'a channel',
      mention('019a8f00-0000-7000-8000-000000000048'),
      (queryClient: ReturnType<typeof cached>) =>
        dropNotificationsOfChannels(queryClient, [CHANNEL]),
    ],
    [
      'a project',
      mention('019a8f00-0000-7000-8000-000000000049', {
        type: 'standup_reminder',
        entityType: 'STANDUP_RUN',
        entityId: ANN,
        payload: { runId: ANN, workspaceSlug: 'team', projectKey: 'WEB' },
        message: null,
      }),
      (queryClient: ReturnType<typeof cached>) =>
        dropNotificationsOfProject(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' }),
    ],
  ])(
    'lets no earlier read of a closed center bring back the names of %s (UL-1068)',
    async (_case, row, drop) => {
      const queryClient = cached([row]);
      const queryKey = getNotificationListQueryKey();
      const answer = Promise.withResolvers<unknown>();
      const earlier = queryClient
        .query({ queryKey, queryFn: () => answer.promise, staleTime: 0 })
        .catch(() => undefined);

      const dropped = drop(queryClient);
      const hidden = listedItems(queryClient);
      expect(hidden).not.toStrictEqual([row]);
      await dropped;
      answer.resolve({ pages: [{ items: [row], nextCursor: null }], pageParams: [undefined] });
      await earlier;

      expect(listedItems(queryClient)).toStrictEqual(hidden);
      // The next open reads it again.
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        fetchStatus: 'idle',
        isInvalidated: true,
      });
    },
  );

  const PULL_REQUEST = {
    id: MESSAGE,
    number: 2,
    title: 'Ship it',
    repository: 'acme/web',
    url: 'https://github.com/acme/web/pull/2',
  };
  const review = (id: string) =>
    mention(id, {
      type: 'review_requested',
      entityType: 'PULL_REQUEST',
      entityId: PULL_REQUEST.id,
      payload: {},
      message: null,
      pullRequest: PULL_REQUEST,
    });
  const HIDDEN_REVIEW = {
    entityId: '',
    payload: {},
    groupKey: null,
    actor: null,
    message: null,
    pullRequest: null,
  };

  // The row does not say which channel or project its repository hangs on.
  it.each([
    [
      'a channel',
      (queryClient: ReturnType<typeof cached>) => dropNotificationsOfChannels(queryClient, [ANN]),
    ],
    [
      'a project',
      (queryClient: ReturnType<typeof cached>) =>
        dropNotificationsOfProject(queryClient, { workspaceSlug: 'team', projectKey: 'API' }),
    ],
  ])('empties every pull request row at once when %s is lost (UL-346)', async (_case, drop) => {
    const row = review('019a8f00-0000-7000-8000-000000000051');
    const other = mention('019a8f00-0000-7000-8000-000000000052');
    const queryClient = cached([row, other]);

    const dropped = drop(queryClient);

    expect(listedItems(queryClient)).toStrictEqual([{ ...row, ...HIDDEN_REVIEW }, other]);
    await dropped;
  });

  describe('a changed connection of a repository (UL-346)', () => {
    const CHANGED = { workspaceSlug: 'team', projectKey: 'WEB', taskKeys: null };
    const row = review('019a8f00-0000-7000-8000-000000000053');

    /** An open center; every read of it waits for `answers[n]`. */
    function openCenter(items: NotificationItem[] | undefined) {
      const queryClient = items ? cached(items) : createQueryClient({ retry: false });
      const answers: PromiseWithResolvers<unknown>[] = [];
      const queryFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
        signal.throwIfAborted();
        const answer = Promise.withResolvers<unknown>();
        answers.push(answer);
        return answer.promise;
      });
      const observer = new QueryObserver(queryClient, {
        queryKey: getNotificationListQueryKey(),
        queryFn,
        staleTime: Infinity,
      });
      const unobserve = observer.subscribe(() => undefined);
      const { socket, emit, count } = fakeSocket();
      const unsubscribe = subscribeToNotifications(queryClient, socket);
      const pages = (listed: NotificationItem[]) => ({
        pages: [page(listed)],
        pageParams: [undefined],
      });
      return {
        queryClient,
        queryFn,
        emit,
        count,
        unsubscribe,
        answer: async (at: number, listed: NotificationItem[]) => {
          answers[at]?.resolve(pages(listed));
          await vi.advanceTimersByTimeAsync(0);
        },
        close: () => {
          unsubscribe();
          unobserve();
        },
      };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('empties the rows at once and the reread brings back what is still visible', async () => {
      const center = openCenter([row]);
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);

      expect(listedItems(center.queryClient)).toStrictEqual([{ ...row, ...HIDDEN_REVIEW }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(center.queryFn).toHaveBeenCalledOnce();
      await center.answer(0, [row]);
      expect(listedItems(center.queryClient)).toStrictEqual([row]);
      center.close();
    });

    it('asks twice for a burst, and takes no answer asked in the middle of it', async () => {
      const center = openCenter([row]);
      for (let event = 0; event < 20; event += 1) {
        center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
        await vi.advanceTimersByTimeAsync(5);
      }
      await center.answer(0, [row]);
      expect(listedItems(center.queryClient)).toStrictEqual([{ ...row, ...HIDDEN_REVIEW }]);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(center.queryFn).toHaveBeenCalledTimes(2);
      await center.answer(1, [row]);
      expect(listedItems(center.queryClient)).toStrictEqual([row]);
      center.close();
    });

    it('replaces a first load that was asked before it', async () => {
      const center = openCenter(undefined);
      expect(center.queryFn).toHaveBeenCalledOnce();
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
      await vi.advanceTimersByTimeAsync(0);
      await center.answer(0, [row]);
      expect(listedItems(center.queryClient)).toEqual([]);

      expect(center.queryFn).toHaveBeenCalledTimes(2);
      await center.answer(1, [{ ...row, ...HIDDEN_REVIEW }]);
      expect(listedItems(center.queryClient)).toStrictEqual([{ ...row, ...HIDDEN_REVIEW }]);
      center.close();
    });

    it.each([
      [
        'a changed connection',
        (_queryClient: ReturnType<typeof cached>, emit: ReturnType<typeof fakeSocket>['emit']) => {
          emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
        },
      ],
      [
        'a lost channel',
        (queryClient: ReturnType<typeof cached>) => {
          void dropNotificationsOfChannels(queryClient, [ANN]);
        },
      ],
    ])('takes no older page asked before %s', async (_case, lose) => {
      const queryClient = createQueryClient({ retry: false });
      const older = Promise.withResolvers<ListNotificationsResponse>();
      let firstReads = 0;
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: getNotificationListQueryKey(),
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam, signal }): Promise<ListNotificationsResponse> => {
          signal.throwIfAborted();
          if (pageParam !== undefined) return older.promise;
          firstReads += 1;
          // The reread after the loss fails: nothing but the rows in the tab is left.
          return firstReads <= 2
            ? Promise.resolve({ items: [row], nextCursor: row.id })
            : Promise.reject(new Error('unreachable'));
        },
        getNextPageParam: (last) => last.nextCursor ?? undefined,
      });
      const unobserve = observer.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      const { socket, emit } = fakeSocket();
      const unsubscribe = subscribeToNotifications(queryClient, socket);
      // The events are heard from the connect on, which reads the list again.
      for (const catchUp of connectionMocks.tasks) void catchUp();
      await vi.advanceTimersByTimeAsync(0);
      void observer.fetchNextPage();

      lose(queryClient, emit);
      older.resolve(page([review('019a8f00-0000-7000-8000-000000000050')]));
      await vi.advanceTimersByTimeAsync(2_000);

      expect(firstReads).toBe(3);
      expect(listedItems(queryClient)).toStrictEqual([{ ...row, ...HIDDEN_REVIEW }]);
      unsubscribe();
      unobserve();
    });

    it('shows a row again that the person sees from now on', async () => {
      const center = openCenter([{ ...row, ...HIDDEN_REVIEW }]);
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
      await vi.advanceTimersByTimeAsync(0);
      await center.answer(0, [row]);
      expect(listedItems(center.queryClient)).toStrictEqual([row]);
      center.close();
    });

    it.each([
      ['changes of named tasks', [row], { ...CHANGED, taskKeys: ['WEB-7'] }],
      ['an invalid payload', [row], { taskKeys: null }],
      ['a center without pull requests', [mention(row.id)], CHANGED],
    ])('asks nothing for %s', async (_case, items, payload) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const center = openCenter(items);
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, payload);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(listedItems(center.queryClient)).toStrictEqual(items);
      expect(center.queryFn).not.toHaveBeenCalled();
      center.close();
    });

    it('asks nothing more after a sign-out', async () => {
      const center = openCenter([row]);
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
      center.emit(TASK_PULL_REQUESTS_CHANGED_EVENT, CHANGED);
      center.unsubscribe();
      expect(center.count()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(center.queryFn.mock.calls.length).toBeLessThanOrEqual(1);
      center.close();
    });
  });

  it('leaves the task of a project with the same key in another workspace', async () => {
    const task = (id: string, workspaceSlug: string) =>
      mention(id, {
        type: 'task_assigned',
        message: null,
        task: { id, key: 'WEB-7', title: 'Fix', projectKey: 'WEB', workspaceSlug },
      });
    const other = task('019a8f00-0000-7000-8000-000000000042', 'other-team');
    const queryClient = cached([task('019a8f00-0000-7000-8000-000000000043', 'team'), other]);

    await dropNotificationsOfProject(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(listedItems(queryClient)[0]?.task).toBeNull();
    expect(listedItems(queryClient)[1]).toEqual(other);
  });
});

describe('applyNotificationRead (UL-343)', () => {
  const readAt = '2026-12-21T10:00:00.000Z';

  it('marks one cached item read at once and rereads the count, however often it is applied', async () => {
    const queryClient = createQueryClient({ retry: false });
    const target = mention('019a8f00-0000-7000-8000-0000000000b1');
    const other = mention('019a8f00-0000-7000-8000-0000000000b2');
    seededList(queryClient, [target, other]);
    const badge = watchedCount(queryClient, 2);
    await badge.reads(1);
    badge.server.unreadCount = 1;

    // The event and the answer of the tab's own PATCH.
    applyNotificationRead(queryClient, { id: target.id, readAt });
    applyNotificationRead(queryClient, { id: target.id, readAt });

    expect(listedItems(queryClient)).toEqual([{ ...target, readAt }, other]);
    await vi.waitFor(() => {
      expect(unreadCount(queryClient)).toBe(1);
    });
    expect(badge.shown).toEqual([2, 1]);
    badge.close();
  });

  it('never takes a read off a count that was read after its commit', async () => {
    const queryClient = createQueryClient({ retry: false });
    const target = mention('019a8f00-0000-7000-8000-0000000000b1');
    // The list predates the read, the count already knows it.
    seededList(queryClient, [target]);
    const badge = watchedCount(queryClient, 4);
    await badge.reads(1);

    applyNotificationRead(queryClient, { id: target.id, readAt });
    await badge.reads(2);

    expect(badge.shown).toEqual([4]);
    badge.close();
  });

  it('rereads the count for a row outside the loaded list', async () => {
    const queryClient = createQueryClient({ retry: false });
    seededList(queryClient, []);
    const badge = watchedCount(queryClient, 3);
    await badge.reads(1);
    badge.server.unreadCount = 2;

    applyNotificationRead(queryClient, { id: '019a8f00-0000-7000-8000-0000000000ff', readAt });

    await vi.waitFor(() => {
      expect(badge.shown).toEqual([3, 2]);
    });
    badge.close();
  });

  it('read-all marks the rows of its cutoff at once and takes the count from the server', async () => {
    const queryClient = createQueryClient({ retry: false });
    const before = mention('019a8f00-0000-7000-8000-0000000000b1', {
      createdAt: '2026-12-21T09:59:59.000Z',
    });
    const after = mention('019a8f00-0000-7000-8000-0000000000b2', {
      createdAt: '2026-12-21T10:00:01.000Z',
    });
    seededList(queryClient, [after, before]);
    const badge = watchedCount(queryClient, 2);
    await badge.reads(1);
    badge.server.unreadCount = 1;

    applyNotificationRead(queryClient, { all: true, upTo: readAt });

    expect(listedItems(queryClient)).toEqual([after, { ...before, readAt }]);
    await vi.waitFor(() => {
      expect(badge.shown).toEqual([2, 1]);
    });
    badge.close();
  });

  it('ignores an invalid payload', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const item = mention('019a8f00-0000-7000-8000-0000000000b1');
    seededList(queryClient, [item]);
    queryClient.setQueryData(getNotificationGetUnreadCountQueryKey(), { unreadCount: 1 });

    applyNotificationRead(queryClient, { id: item.id });

    expect(listedItems(queryClient)[0]?.readAt).toBeNull();
    expect(unreadCount(queryClient)).toBe(1);
    expect(queryClient.getQueryState(getNotificationGetUnreadCountQueryKey())?.isInvalidated).toBe(
      false,
    );
  });
});

describe('notification:read while the list is being read (UL-343)', () => {
  it('marks a held live notification too, so it does not come back unread', async () => {
    const center = openCenter();
    const older = mention('019a8f00-0000-7000-8000-0000000000a1');
    const fresh = mention('019a8f00-0000-7000-8000-0000000000a2');
    const readAt = '2026-12-21T10:00:00.000Z';

    center.emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
    center.emit(NOTIFICATION_READ_EVENT, { id: fresh.id, readAt });
    await center.answer(page([older]));
    await center.settled();

    const inserted = listedItems(center.queryClient).find((item) => item.id === fresh.id);
    expect(inserted?.readAt).toBe(readAt);
    center.close();
    center.unsubscribe();
  });

  it('repairs a stale row in a list answer that was read before the read commit', async () => {
    const center = openCenter();
    const item = mention('019a8f00-0000-7000-8000-0000000000b2');
    const readAt = '2026-12-21T10:00:00.000Z';

    // The SQL query produced this unread row, the PATCH committed afterwards, and only then the
    // answer reached the cache. The socket event is still the fact that must win.
    center.emit(NOTIFICATION_READ_EVENT, { id: item.id, readAt });
    await center.answer(page([item]));
    await center.settled();

    expect(listedItems(center.queryClient).find((row) => row.id === item.id)?.readAt).toBe(readAt);
    center.close();
    center.unsubscribe();
  });

  it('knows a read from the answer of its own PATCH too', async () => {
    const center = openCenter();
    const item = mention('019a8f00-0000-7000-8000-0000000000b2');
    const readAt = '2026-12-21T10:00:00.000Z';

    // The event was lost: only the shared handler heard of the read.
    applyNotificationRead(center.queryClient, { id: item.id, readAt });
    await center.answer(page([item]));
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([{ ...item, readAt }]);
    center.close();
    center.unsubscribe();
  });

  it.each([
    ['the first load', false],
    ['a reread', true],
  ])('replaces %s that may predate a read-all', async (_name, loaded) => {
    const center = openCenter();
    const item = mention('019a8f00-0000-7000-8000-0000000000b3', {
      createdAt: '2026-12-21T09:59:59.000Z',
    });
    if (loaded) {
      await center.answer(page([item]));
      await center.settled();
      void center.observer.refetch();
    }
    const stale = center.answers.shift()!;
    const upTo = '2026-12-21T10:00:00.000Z';

    center.emit(NOTIFICATION_READ_EVENT, { all: true, upTo });
    await vi.waitFor(() => {
      expect(center.answers).toHaveLength(1);
    });
    stale(page([item]));
    await center.answer(page([{ ...item, readAt: upTo }]));
    await center.settled();

    expect(listedItems(center.queryClient)).toEqual([{ ...item, readAt: upTo }]);
    center.close();
    center.unsubscribe();
  });

  // The worker sets `createdAt` before its transaction commits: the read-all did not see the row,
  // the server keeps it unread, and its cutoff must not hide that.
  describe('a notification committed after a read-all with an earlier createdAt', () => {
    const upTo = '2026-12-21T10:00:00.000Z';
    const late = mention('019a8f00-0000-7000-8000-0000000000b5', {
      createdAt: '2026-12-21T09:59:59.000Z',
    });

    it('ends unread when its event comes before the read-all', async () => {
      const center = openCenter();
      await center.answer(page([]));
      await center.settled();

      center.emit(NOTIFICATION_NEW_EVENT, { notification: late });
      center.emit(NOTIFICATION_READ_EVENT, { all: true, upTo });
      await center.answer(page([late]));
      await center.settled();

      expect(listedItems(center.queryClient)).toEqual([late]);
      center.close();
      center.unsubscribe();
    });

    it('stays unread when its event comes after the read-all, and in every later read', async () => {
      const center = openCenter();
      await center.answer(page([]));
      await center.settled();

      center.emit(NOTIFICATION_READ_EVENT, { all: true, upTo });
      // Its commit came after the reread's SQL: only the event carries it.
      await vi.waitFor(() => {
        expect(center.answers).toHaveLength(1);
      });
      center.emit(NOTIFICATION_NEW_EVENT, { notification: late });
      await center.answer(page([]));
      await center.settled();
      expect(listedItems(center.queryClient)).toEqual([late]);

      void center.observer.refetch();
      await center.answer(page([late]));
      await center.settled();
      expect(listedItems(center.queryClient)).toEqual([late]);
      center.close();
      center.unsubscribe();
    });
  });

  it('stops applying read events after unsubscribe', () => {
    const queryClient = createQueryClient({ retry: false });
    const item = mention('019a8f00-0000-7000-8000-0000000000b1');
    seededList(queryClient, [item]);
    const { socket, emit } = fakeSocket();
    const unsubscribe = subscribeToNotifications(queryClient, socket);

    unsubscribe();
    emit(NOTIFICATION_READ_EVENT, { id: item.id, readAt: '2026-12-21T10:00:00.000Z' });

    expect(listedItems(queryClient)[0]?.readAt).toBeNull();
  });
});
