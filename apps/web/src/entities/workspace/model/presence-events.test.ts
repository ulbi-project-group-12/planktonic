import { PRESENCE_CHANGED_EVENT, type WorkspacePresenceResponse } from '@app/contracts';
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AppSocket, createQueryClient } from '@/shared/api';
import { getWorkspacePresenceQueryKey } from '../api/use-workspace-presence';
import { applyPresenceChanged, subscribeToPresence } from './presence-events';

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

const ADA = '019a8f00-0000-7000-8000-00000000000a';
const BOB = '019a8f00-0000-7000-8000-00000000000b';

function seeded() {
  const queryClient = createQueryClient({ retry: false });
  const one = getWorkspacePresenceQueryKey('one');
  const two = getWorkspacePresenceQueryKey('two');
  queryClient.setQueryData<WorkspacePresenceResponse>(one, { onlineUserIds: [BOB] });
  queryClient.setQueryData<WorkspacePresenceResponse>(two, { onlineUserIds: [ADA, BOB] });
  const online = (key: readonly unknown[]) =>
    queryClient.getQueryData<WorkspacePresenceResponse>(key)?.onlineUserIds;
  return { queryClient, one, two, online };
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

afterEach(() => {
  connectionMocks.tasks.clear();
  vi.clearAllMocks();
});

describe('applyPresenceChanged', () => {
  it('adds a user who came online to every cached snapshot, once', () => {
    const { queryClient, one, two, online } = seeded();

    applyPresenceChanged(queryClient, { userId: ADA, status: 'online' });

    expect(online(one)).toEqual([BOB, ADA]);
    expect(online(two)).toEqual([BOB, ADA]);
  });

  it('removes a user who went offline, whatever the case of the id', () => {
    const { queryClient, one, two, online } = seeded();

    applyPresenceChanged(queryClient, { userId: ADA.toUpperCase(), status: 'offline' });

    expect(online(one)).toEqual([BOB]);
    expect(online(two)).toEqual([BOB]);
  });

  it('ignores an invalid payload', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, two, online } = seeded();

    applyPresenceChanged(queryClient, { userId: 'ada', status: 'away' });

    expect(online(two)).toEqual([ADA, BOB]);
  });
});

describe('subscribeToPresence', () => {
  it('applies presence:changed while subscribed and stops after the unsubscribe', () => {
    const { queryClient, one, online } = seeded();
    const { socket, emit, count } = fakeSocket();

    const unsubscribe = subscribeToPresence(queryClient, socket);
    emit(PRESENCE_CHANGED_EVENT, { userId: ADA, status: 'online' });
    expect(online(one)).toEqual([BOB, ADA]);

    unsubscribe();
    expect(count()).toBe(0);
    expect(connectionMocks.tasks.size).toBe(0);
  });

  it('loads a snapshot again when a change arrives while it is loading', async () => {
    const queryClient = createQueryClient({ retry: false });
    const key = getWorkspacePresenceQueryKey('one');
    const responses = [
      // The first load read the snapshot before ADA came online, and answers after the event.
      new Promise<WorkspacePresenceResponse>((resolve) => {
        setTimeout(() => {
          resolve({ onlineUserIds: [BOB] });
        }, 0);
      }),
      Promise.resolve<WorkspacePresenceResponse>({ onlineUserIds: [BOB, ADA] }),
    ];
    const queryFn = vi.fn(() => responses.shift()!);
    const { socket, emit } = fakeSocket();
    subscribeToPresence(queryClient, socket);

    // An observer, as in the app: only an observed snapshot is loaded again after an invalidate.
    const observer = new QueryObserver(queryClient, { queryKey: key, queryFn });
    const unobserve = observer.subscribe(() => undefined);
    expect(queryClient.isFetching({ queryKey: key })).toBe(1);
    emit(PRESENCE_CHANGED_EVENT, { userId: ADA, status: 'online' });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData<WorkspacePresenceResponse>(key)?.onlineUserIds).toEqual([
        BOB,
        ADA,
      ]);
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
    unobserve();
  });

  it('reloads every snapshot on connect, since events may have been missed', async () => {
    const { queryClient, one, two } = seeded();
    const { socket } = fakeSocket();
    subscribeToPresence(queryClient, socket);

    await [...connectionMocks.tasks][0]!();

    expect(queryClient.getQueryState(one)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(two)?.isInvalidated).toBe(true);
  });

  it('reloads quietly when it subscribes on a live connection', () => {
    const { queryClient } = seeded();
    const { socket } = fakeSocket(true);

    subscribeToPresence(queryClient, socket);

    expect(connectionMocks.runCatchUp).toHaveBeenCalledOnce();
  });
});
