import { QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
} from '@app/contracts';
import {
  createQueryClient,
  getChannelGetByIdQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListGroupConversationsQueryKey,
  getChannelListMembersQueryKey,
  getChannelListQueryKey,
  getMessagesListQueryKey,
  type AppSocket,
} from '@/shared/api';
import {
  applyChannelChanged,
  applyChannelRemoved,
  applyDirectMessagesChanged,
  subscribeToChannelAccess,
} from './access-events';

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
    syncWith: vi.fn<(task: () => Promise<void>) => Promise<void>>(() => Promise.resolve()),
    // Runs the task like the transport does; only the state bookkeeping is left out.
    runCatchUp: vi.fn<(task: () => Promise<void>) => Promise<void>>((task) => task()),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    registerCatchUp: connectionMocks.registerCatchUp,
    syncWith: connectionMocks.syncWith,
    runCatchUp: connectionMocks.runCatchUp,
  };
});

beforeEach(() => {
  connectionMocks.tasks.clear();
  connectionMocks.registerCatchUp.mockClear();
  connectionMocks.syncWith.mockClear();
  connectionMocks.runCatchUp.mockClear();
});

const LOST = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const KEPT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';
const DM = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e61';
const GROUP = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e62';

function seeded() {
  const queryClient = createQueryClient({ retry: false });
  const keys = {
    list: getChannelListQueryKey('team', 'WEB'),
    directMessages: getChannelListDirectMessagesQueryKey('team'),
    lostDetail: getChannelGetByIdQueryKey('team', LOST),
    keptDetail: getChannelGetByIdQueryKey('team', KEPT),
    lostFeed: getMessagesListQueryKey(LOST, { limit: '50' }),
    keptFeed: getMessagesListQueryKey(KEPT, { limit: '50' }),
    lostMembers: getChannelListMembersQueryKey('team', LOST),
  };
  for (const key of Object.values(keys)) queryClient.setQueryData(key, { cached: true });
  return { queryClient, keys };
}

describe('applyChannelRemoved', () => {
  it('refetches channel lists and the lost channel, and drops its feed and roster', async () => {
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });

    const state = (key: readonly unknown[]) => queryClient.getQueryState(key);
    expect(state(keys.list)?.isInvalidated).toBe(true);
    expect(state(keys.directMessages)?.isInvalidated).toBe(true);
    expect(state(keys.lostDetail)?.isInvalidated).toBe(true);
    expect(state(keys.lostFeed)).toBeUndefined();
    expect(state(keys.lostMembers)).toBeUndefined();
    // Other channels keep their cache.
    expect(state(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(state(keys.keptFeed)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [] });

    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryData(keys.lostFeed)).toEqual({ cached: true });
    warn.mockRestore();
  });
});

describe('subscribeToChannelAccess', () => {
  function fakeSocket() {
    const listeners = new Map<string, Set<(payload?: unknown) => void>>();
    const socket = {
      connected: false,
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

  function runRegisteredCatchUp(): Promise<void> {
    const task = [...connectionMocks.tasks][0];
    expect(task).toBeDefined();
    return task?.() ?? Promise.resolve();
  }

  it('listens to channel:removed until unsubscribed', async () => {
    const { socket, emit, count } = fakeSocket();
    const { queryClient, keys } = seeded();

    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    expect(socket.on).toHaveBeenCalledWith(CHANNEL_REMOVED_EVENT, expect.any(Function));
    expect(socket.on).not.toHaveBeenCalledWith('connect', expect.any(Function));
    expect(connectionMocks.registerCatchUp).toHaveBeenCalledTimes(1);
    emit(CHANNEL_REMOVED_EVENT, { channelIds: [LOST] });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.lostFeed)).toBeUndefined();
    });
    unsubscribe();
    expect(count()).toBe(0);
  });

  it('refreshes the direct-message list and that DM when a conversation changes', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const other = getChannelListDirectMessagesQueryKey('other-team');
    queryClient.setQueryData(other, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: LOST });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    // The feed of the DM stays: only who may write changed.
    expect(queryClient.getQueryState(keys.lostFeed)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('refetches that channel and its roster when the channel role of the user changes (UL-464)', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(CHANNEL_CHANGED_EVENT, { workspaceSlug: 'team', channelId: LOST });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostMembers)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.lostFeed)?.isInvalidated).toBe(false);
    unsubscribe();
    expect(socket.off).toHaveBeenCalledWith(CHANNEL_CHANGED_EVENT, expect.any(Function));
  });

  it('ignores an invalid channel:changed payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelChanged(queryClient, { channelId: LOST });

    expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('ignores an invalid direct-messages:changed payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyDirectMessagesChanged(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('refetches a cached DM and group, but not other channels, on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const dm = getChannelGetByIdQueryKey('team', DM);
    const group = getChannelGetByIdQueryKey('team', GROUP);
    queryClient.setQueryData(dm, { id: DM, type: 'DM' });
    queryClient.setQueryData(group, { id: GROUP, type: 'GROUP' });
    queryClient.setQueryData(keys.keptDetail, { id: KEPT, type: 'PUBLIC' });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(dm)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(group)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(dm)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(group)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  /** Observes a detail whose fetches the test answers by hand, as a mounted page would. */
  function observeDetail(
    queryClient: ReturnType<typeof createQueryClient>,
    queryKey: readonly unknown[],
    initialData?: unknown,
  ) {
    const answers: ((value: unknown) => void)[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () =>
        new Promise<unknown>((resolve) => {
          answers.push(resolve);
        }),
      ...(initialData === undefined ? {} : { initialData, staleTime: Infinity }),
    });
    return { answers, stop: observer.subscribe(() => undefined) };
  }

  it('cancels and refetches a DM whose first load is in flight on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const dm = getChannelGetByIdQueryKey('team', DM);
    // The sidebar's DM list names the DM.
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey('team'), [
      { channelId: DM.toUpperCase(), peer: { userId: KEPT, name: 'Мария', active: true } },
    ]);
    const pending = observeDetail(queryClient, dm);
    // A loaded public channel: nothing about it can have been missed.
    const loaded = observeDetail(queryClient, getChannelGetByIdQueryKey('team', KEPT), {
      id: KEPT,
      type: 'PUBLIC',
    });
    expect(pending.answers).toHaveLength(1);
    expect(loaded.answers).toHaveLength(0);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    // The first load read the DM before the disconnect; its peer left meanwhile.
    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    // The fresh answer lands first, then the stale one: the cancelled load must not overwrite it.
    pending.answers[1]!({ active: false });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(dm)).toEqual({ active: false });
    });
    pending.answers[0]!({ active: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(dm)).toEqual({ active: false });
    expect(loaded.answers).toHaveLength(0);
    await catchUp;

    unsubscribe();
    pending.stop();
    loaded.stop();
  });

  it('cancels and refetches a detail in its first load on a reconnect also with no cached DM list', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const dm = getChannelGetByIdQueryKey('team', DM);
    // The DM page opened before the sidebar's DM list arrived: nothing says it is a DM yet.
    const pending = observeDetail(queryClient, dm);
    const loaded = observeDetail(queryClient, getChannelGetByIdQueryKey('team', KEPT), {
      id: KEPT,
      type: 'PUBLIC',
    });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    // The fresh answer lands first, then the stale one: the cancelled load must not overwrite it.
    pending.answers[1]!({ type: 'DM', active: false });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(dm)).toEqual({ type: 'DM', active: false });
    });
    pending.answers[0]!({ type: 'DM', active: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(dm)).toEqual({ type: 'DM', active: false });
    // A loaded public channel detail is not refetched.
    expect(loaded.answers).toHaveLength(0);
    expect(queryClient.getQueryState(getChannelGetByIdQueryKey('team', KEPT))?.isInvalidated).toBe(
      false,
    );
    await catchUp;

    unsubscribe();
    pending.stop();
    loaded.stop();
  });

  it('cancels a group list whose first load is in flight on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const groups = getChannelListGroupConversationsQueryKey('team');
    // The first list load read `[]` before the disconnect; a group was created meanwhile.
    const pending = observeDetail(queryClient, groups);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    const fresh = [{ channelId: GROUP, participants: [] }];
    pending.answers[1]!(fresh);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(groups)).toEqual(fresh);
    });
    pending.answers[0]!([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(groups)).toEqual(fresh);
    await catchUp;

    unsubscribe();
    pending.stop();
  });

  it('refetches the channel lists on a reconnect, when a channel:removed may have been missed', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(true);
    });
    // Only the lists: the feeds refetch on their own connect.
    expect(queryClient.getQueryState(keys.keptFeed)?.isInvalidated).toBe(false);
    unsubscribe();
  });
  it('runs the catch-up quietly when it subscribes on a live connection', async () => {
    const { socket } = fakeSocket();
    (socket as { connected: boolean }).connected = true;
    const { queryClient, keys } = seeded();

    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    // Not a reconnect: no `syncWith`, so no syncing banner.
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);
    expect(connectionMocks.syncWith).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('keeps a direct-messages:changed refetch during a catch-up in the sync bookkeeping', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const directMessages = getChannelListDirectMessagesQueryKey('team');
    const list = observeDetail(queryClient, directMessages, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    let caughtUp = false;
    const catchUp = runRegisteredCatchUp().then(() => {
      caughtUp = true;
    });
    await vi.waitFor(() => {
      expect(list.answers).toHaveLength(1);
    });

    // The change lands while the catch-up's read is in flight: that read is cancelled.
    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: DM });
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);
    const replacement = connectionMocks.runCatchUp.mock.results[0]?.value as Promise<void>;
    let replaced = false;
    void replacement.then(() => {
      replaced = true;
    });
    await vi.waitFor(() => {
      expect(list.answers).toHaveLength(2);
    });
    await catchUp;
    expect(caughtUp).toBe(true);
    // The catch-up settled with the cancelled read; the replacement is still counted.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(replaced).toBe(false);

    const fresh = [{ channelId: DM, peer: { userId: KEPT, name: 'Мария', active: true } }];
    list.answers[1]!(fresh);
    await replacement;
    expect(queryClient.getQueryData(directMessages)).toEqual(fresh);

    // Outside a catch-up an event refetches on its own.
    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: DM });
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);

    unsubscribe();
    list.stop();
  });
});
