import { InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  type NotificationItem,
} from '@app/contracts';
import {
  type AppSocket,
  createQueryClient,
  getNotificationGetUnreadCountQueryKey,
  getNotificationListQueryKey,
} from '@/shared/api';
import { applyNotificationNew, subscribeToNotifications } from './notification-events';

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

function mention(id: string): NotificationItem {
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
