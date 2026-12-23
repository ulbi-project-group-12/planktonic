import { QueryObserver } from '@tanstack/react-query';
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
      // The first load read before the commit and answers after the event.
      new Promise<{ unreadCount: number }>((resolve) => {
        setTimeout(() => {
          resolve({ unreadCount: 2 });
        }, 0);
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
