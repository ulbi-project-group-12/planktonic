import { InfiniteQueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  NOTIFICATION_READ_EVENT,
  type NotificationItem,
} from '@app/contracts';
import {
  type AppSocket,
  createQueryClient,
  getNotificationGetUnreadCountQueryKey,
  getNotificationListQueryKey,
} from '@/shared/api';
import { dropNotificationsOfChannels, subscribeToNotifications } from './notification-events';
import { CONFIRM_LIMIT_MS } from './unconfirmed-rows';

const tasks = vi.hoisted(() => new Set<() => Promise<void>>());

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  registerCatchUp: (task: () => Promise<void>) => {
    tasks.add(task);
    return () => tasks.delete(task);
  },
}));

const KEY = getNotificationListQueryKey();
const CHANNEL = '019a8f00-0000-7000-8000-00000000000b';

function row(end: string, name = 'secret'): NotificationItem {
  return {
    id: `019a8f00-0000-7000-8000-0000000000${end}`,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: CHANNEL,
    payload: {},
    groupKey: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    readAt: null,
    actor: null,
    message: {
      id: CHANNEL,
      channelId: CHANNEL,
      parentId: null,
      deleted: false,
      channel: { type: 'PRIVATE', name, workspaceSlug: 'team' },
    },
    task: null,
    pullRequest: null,
  };
}

const page = (items: NotificationItem[], more = false): ListNotificationsResponse => ({
  items,
  nextCursor: more ? items.at(-1)!.id : null,
});

interface Asked {
  cursor: string | undefined;
  answer: (page: ListNotificationsResponse) => Promise<void>;
  fail: (error?: Error) => Promise<void>;
}

/** The list against a server the test answers by hand; `asked` holds its requests in order. */
function setUp({ open = true, retry = false, isOnScreen = true } = {}) {
  const queryClient = createQueryClient({ retry });
  const asked: Asked[] = [];
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: KEY,
    meta: { isOnScreen },
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      signal.throwIfAborted();
      const request = Promise.withResolvers<ListNotificationsResponse>();
      const settle = async (act: () => void) => {
        act();
        await vi.advanceTimersByTimeAsync(0);
      };
      asked.push({
        cursor: pageParam,
        answer: (response) =>
          settle(() => {
            request.resolve(response);
          }),
        fail: (error = new Error('unreachable')) =>
          settle(() => {
            request.reject(error);
          }),
      });
      return request.promise;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const socket = {
    connected: false,
    on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
  } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
  const stop = subscribeToNotifications(queryClient, socket);
  let close = open ? observer.subscribe(() => undefined) : () => undefined;
  const names = () =>
    queryClient
      .getQueryData<{ pages: ListNotificationsResponse[] }>(KEY)
      ?.pages.flatMap(({ items }) => items.map(({ message }) => message?.channel.name));
  return {
    queryClient,
    observer,
    asked,
    names,
    stop,
    status: () => observer.getCurrentResult().status,
    emit: (event: string, payload: unknown) => listeners.get(event)?.(payload),
    connect: async () => {
      for (const task of [...tasks]) void task();
      await vi.advanceTimersByTimeAsync(0);
    },
    close: () => {
      close();
    },
    reopen: async () => {
      close = observer.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

/** An open center that has read `items` before the connection was lost. */
async function opened(
  items = [row('a1')],
  options: { more?: boolean; retry?: boolean; isOnScreen?: boolean } = {},
) {
  const center = setUp(options);
  await center.asked[0]!.answer(page(items, options.more));
  expect(center.names()).toHaveLength(items.length);
  return center;
}

describe('the loaded rows after a reconnect (UL-1113)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    tasks.clear();
    vi.useRealTimers();
  });

  const NEW = { notification: row('a9', 'new') };
  const READ = { id: row('a1').id, readAt: '2026-12-21T11:00:00.000Z' };

  it('stay as they are while a healthy reread runs, and it asks once', async () => {
    const center = await opened();
    await center.connect();
    expect(center.names()).toEqual(['secret']);
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS - 1);
    expect(center.names()).toEqual(['secret']);

    await center.asked[1]!.answer(page([row('a1', 'renamed')]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(center.names()).toEqual(['renamed']);
    expect(center.asked).toHaveLength(2);
    // Confirmed: a later failure without a reconnect takes nothing out.
    void center.observer.refetch();
    await center.asked[2]!.fail();
    expect(center.names()).toEqual(['renamed']);
  });

  it.each([
    ['a new notification', NOTIFICATION_NEW_EVENT, NEW],
    ['a read', NOTIFICATION_READ_EVENT, READ],
  ])('leave when the reread fails, and %s does not bring them back', async (_what, event, data) => {
    const center = await opened();
    await center.connect();
    await center.asked[1]!.fail();
    expect(center.names()).toBeUndefined();

    center.emit(event, data);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(center.names()).toBeUndefined();
    expect(center.status()).toBe('error');
    // No live event asks for the list by itself.
    expect(center.asked).toHaveLength(2);

    void center.observer.refetch();
    await center.asked[2]!.answer(page([row('a9', 'new')]));
    expect(center.names()).toEqual(['new']);
  });

  it('leave at the limit when the reread is slow; its answer brings back what is visible', async () => {
    const center = await opened();
    await center.connect();
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS);
    expect(center.names()).toBeUndefined();
    // Loading, not failed and not empty.
    expect(center.status()).toBe('pending');

    center.emit(NOTIFICATION_NEW_EVENT, NEW);
    expect(center.names()).toBeUndefined();
    await center.asked[1]!.answer(page([row('a1', 'visible')]));
    // The notification came while the list was being read.
    expect(center.names()).toEqual(['new', 'visible']);
    expect(center.asked).toHaveLength(2);
  });

  it('leave at the limit while a failed reread is tried again', async () => {
    const center = await opened(undefined, { retry: true });
    await center.connect();
    await center.asked[1]!.fail(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS);
    expect(center.names()).toBeUndefined();
    await center.asked[2]!.answer(page([row('a1', 'visible')]));
    expect(center.names()).toEqual(['visible']);
  });

  it('do not come back with the state that a cancelled reread restores', async () => {
    const center = await opened();
    await center.connect();
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS);

    await center.queryClient.cancelQueries({ queryKey: KEY });
    expect(center.names()).toBeUndefined();
    void dropNotificationsOfChannels(center.queryClient, [CHANNEL]);
    await vi.advanceTimersByTimeAsync(0);
    expect(center.names()).toBeUndefined();
    await center.asked.at(-1)!.answer(page([row('a1', 'visible')]));
    expect(center.names()).toEqual(['visible']);
  });

  it('are not confirmed by an answer asked before the reconnect', async () => {
    const center = await opened();
    void center.observer.refetch();
    await center.connect();
    await center.asked[1]!.answer(page([row('a1', 'before')]));
    expect(center.names()).toEqual(['secret']);
    await center.asked[2]!.fail();
    expect(center.names()).toBeUndefined();
  });

  it('are not confirmed by an earlier answer that lands in the moment of the reconnect', async () => {
    const center = await opened();
    void center.observer.refetch();
    const landed = center.asked[1]!.answer(page([row('a1', 'before')]));
    await center.connect();
    await landed;
    expect(center.names()).toEqual(['secret']);
    await center.asked[2]!.fail();
    expect(center.names()).toBeUndefined();
  });

  it('are not confirmed by a live event that changes them', async () => {
    const center = await opened();
    await center.connect();
    center.emit(NOTIFICATION_READ_EVENT, READ);
    center.emit(NOTIFICATION_NEW_EVENT, NEW);
    expect(center.names()).toEqual(['new', 'secret']);
    await center.asked[1]!.fail();
    expect(center.names()).toBeUndefined();
  });

  it('share one limit when connects follow each other, and the last one counts', async () => {
    const center = await opened();
    await center.connect();
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS / 2);
    await center.connect();
    // Asked between the two connects.
    await center.asked[1]!.answer(page([row('a1', 'between')]));
    expect(center.names()).toEqual(['secret']);
    await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS / 2);
    expect(center.names()).toBeUndefined();

    await center.connect();
    expect(center.names()).toBeUndefined();
    expect(center.asked).toHaveLength(4);
    await center.asked[3]!.answer(page([row('a1', 'visible')]));
    expect(center.names()).toEqual(['visible']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(center.names()).toEqual(['visible']);
    expect(center.asked).toHaveLength(4);
  });

  it('are in doubt again at every reconnect, after hours too', async () => {
    const center = await opened();
    await center.connect();
    await center.asked[1]!.answer(page([row('a1')]));
    await vi.advanceTimersByTimeAsync(5 * 3_600_000);
    await center.connect();
    await center.asked[2]!.fail();
    expect(center.names()).toBeUndefined();
  });

  describe('with "load more"', () => {
    it('asked before the reconnect, take no page of it', async () => {
      const center = await opened([row('a1')], { more: true });
      void center.observer.fetchNextPage();
      await center.connect();
      await center.asked[1]!.answer(page([row('a0', 'older')]));
      expect(center.names()).toEqual(['secret']);
      await center.asked[2]!.fail();
      expect(center.names()).toBeUndefined();
    });

    it('in place of the reread, are read again after it, once', async () => {
      const center = await opened([row('a1')], { more: true });
      await center.connect();
      void center.observer.fetchNextPage();
      await center.asked[2]!.answer(page([row('a0', 'older')]));
      // One reread of both pages.
      await center.asked[3]!.answer(page([row('a1', 'visible')], true));
      await center.asked[4]!.answer(page([row('a0', 'older')]));
      expect(center.names()).toEqual(['visible', 'older']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(center.names()).toEqual(['visible', 'older']);
      expect(center.asked).toHaveLength(5);
    });

    it('in place of the reread, leave when that page or the reread after it fails', async () => {
      for (const failing of [2, 3]) {
        const center = await opened([row('a1')], { more: true });
        await center.connect();
        void center.observer.fetchNextPage();
        if (failing === 3) await center.asked[2]!.answer(page([row('a0', 'older')]));
        await center.asked[failing]!.fail();
        expect(center.names()).toBeUndefined();
        center.close();
        center.stop();
      }
    });

    it('still running at the limit, do not come back with its answer', async () => {
      const center = await opened([row('a1')], { more: true });
      await center.connect();
      void center.observer.fetchNextPage();
      await vi.advanceTimersByTimeAsync(CONFIRM_LIMIT_MS);
      expect(center.names()).toBeUndefined();
      await center.asked[2]!.answer(page([row('a0', 'older')]));
      expect(center.names()).toBeUndefined();
      expect(center.asked).toHaveLength(4);
    });
  });

  it('leave at once when nobody looks at them, and the next open reads the list', async () => {
    const center = await opened();
    center.close();
    await center.connect();
    expect(center.names()).toBeUndefined();
    expect(center.asked).toHaveLength(1);

    await center.reopen();
    expect(center.asked).toHaveLength(2);
    expect(center.status()).toBe('pending');
    await center.asked[1]!.answer(page([row('a1', 'visible')]));
    expect(center.names()).toEqual(['visible']);
  });

  it('leave at once when the center is closed, and are read again all the same', async () => {
    const center = await opened(undefined, { isOnScreen: false });
    await center.connect();
    expect(center.names()).toBeUndefined();
    expect(center.asked).toHaveLength(2);
    await center.asked[1]!.answer(page([row('a1', 'visible')]));
    expect(center.names()).toEqual(['visible']);
  });

  it('leave when a read fails while the events are not heard', async () => {
    const center = await opened();
    await center.connect();
    await center.asked[1]!.answer(page([row('a1')]));
    center.emit('disconnect', 'transport close');
    expect(center.names()).toEqual(['secret']);
    void center.observer.refetch();
    await center.asked[2]!.fail();
    center.emit(NOTIFICATION_READ_EVENT, READ);
    expect(center.names()).toBeUndefined();
  });

  it('leave when a read fails before the first connect', async () => {
    const center = await opened();
    void center.observer.refetch();
    await center.asked[1]!.fail();
    expect(center.names()).toBeUndefined();
  });

  it('leave at once when a failed read hides them already', async () => {
    const center = await opened();
    await center.connect();
    await center.asked[1]!.answer(page([row('a1')]));
    void center.observer.refetch();
    await center.asked[2]!.fail();
    expect(center.names()).toEqual(['secret']);
    await center.connect();
    center.emit(NOTIFICATION_READ_EVENT, READ);
    expect(center.names()).toBeUndefined();
  });

  it('leave the unread count alone', async () => {
    const center = await opened();
    const key = getNotificationGetUnreadCountQueryKey();
    center.queryClient.setQueryData(key, { unreadCount: 3 });
    await center.connect();
    await center.asked[1]!.fail();
    expect(center.queryClient.getQueryData(key)).toEqual({ unreadCount: 3 });
  });

  it('are left to the sign-out once it has stopped the events', async () => {
    const center = await opened();
    await center.connect();
    center.stop();
    center.close();
    center.queryClient.clear();
    // The next person's list.
    center.queryClient.setQueryData(KEY, {
      pages: [page([row('b1', 'theirs')])],
      pageParams: [undefined],
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(center.names()).toEqual(['theirs']);
    expect(center.asked).toHaveLength(2);
  });
});
