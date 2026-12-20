import { QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_UPDATED_EVENT } from '@app/contracts';
import {
  createQueryClient,
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListMineQueryKey,
  getTaskListQueryKey,
  type AppSocket,
} from '@/shared/api';
import { applyTaskUpdated, subscribeToTaskRealtime } from './use-task-realtime-events';

const socketMocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const fake = {
    on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return fake;
    }),
    off: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      listeners.get(event)?.delete(listener);
      return fake;
    }),
  };
  return {
    listeners,
    getSocket: vi.fn(() => fake),
    emit: (event: string, payload?: unknown) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    },
    count: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    clear: () => {
      listeners.clear();
    },
  };
});

const connectionMocks = vi.hoisted(() => ({
  // Runs the task like the transport does; only the state bookkeeping is left out.
  runCatchUp: vi.fn<(task: () => Promise<void>) => Promise<void>>((task) => task()),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    getSocket: socketMocks.getSocket,
    runCatchUp: connectionMocks.runCatchUp,
  };
});

beforeEach(() => {
  socketMocks.clear();
  socketMocks.getSocket.mockClear();
  connectionMocks.runCatchUp.mockClear();
});

function fakeSocket(): Pick<AppSocket, 'on' | 'off'> {
  return socketMocks.getSocket() as unknown as Pick<AppSocket, 'on' | 'off'>;
}

describe('applyTaskUpdated', () => {
  it('invalidates the task list, board, task detail and task history of the affected project', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getTaskListQueryKey('team', 'WEB');
    const boardKey = getBoardGetQueryKey('team', 'WEB');
    const detailKey = getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1');
    const eventsKey = getTaskListEventsQueryKey('team', 'WEB', 'WEB-1');
    const otherListKey = getTaskListQueryKey('team', 'APP');
    const otherDetailKey = getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-2');
    for (const key of [listKey, boardKey, detailKey, eventsKey, otherListKey, otherDetailKey]) {
      queryClient.setQueryData(key, { cached: true });
    }

    applyTaskUpdated(queryClient, {
      workspaceSlug: 'team',
      task: { key: 'WEB-1', projectKey: 'WEB', title: 'Updated', status: 'IN_PROGRESS' },
      version: 3,
    });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(boardKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(eventsKey)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(otherListKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const listKey = getTaskListQueryKey('team', 'WEB');
    queryClient.setQueryData(listKey, { cached: true });

    applyTaskUpdated(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('cancels in-flight queries before invalidating them', async () => {
    const queryClient = createQueryClient({ retry: false });
    const cancelQueries = vi.spyOn(queryClient, 'cancelQueries');
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    for (const key of [
      getTaskListQueryKey('team', 'WEB'),
      getBoardGetQueryKey('team', 'WEB'),
      getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
      getTaskListEventsQueryKey('team', 'WEB', 'WEB-1'),
      getTaskListMineQueryKey('team'),
    ]) {
      queryClient.setQueryData(key, { cached: true });
    }

    applyTaskUpdated(queryClient, {
      workspaceSlug: 'team',
      task: { key: 'WEB-1', projectKey: 'WEB', title: 'Updated', status: 'IN_PROGRESS' },
      version: 3,
    });

    await vi.waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalled();
    });
    expect(cancelQueries).toHaveBeenCalledTimes(5);
    expect(invalidateQueries).toHaveBeenCalledTimes(5);
    expect(cancelQueries.mock.invocationCallOrder[0]!).toBeLessThan(
      invalidateQueries.mock.invocationCallOrder[0]!,
    );
  });
});

describe('applyTaskUpdated and "My work" (UL-310)', () => {
  const updated = {
    workspaceSlug: 'team',
    task: { key: 'WEB-1', projectKey: 'WEB', title: 'Updated', status: 'DONE' },
    version: 3,
  };

  it('refreshes the list of that workspace only', async () => {
    const queryClient = createQueryClient({ retry: false });
    const mine = getTaskListMineQueryKey('team');
    const otherWorkspace = getTaskListMineQueryKey('other-team');
    queryClient.setQueryData(mine, []);
    queryClient.setQueryData(otherWorkspace, []);

    applyTaskUpdated(queryClient, updated);

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(mine)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
  });

  it.each([
    ['"My work"', getTaskListMineQueryKey('team')],
    ['the task list', getTaskListQueryKey('team', 'WEB')],
    ['the board', getBoardGetQueryKey('team', 'WEB')],
    ['the task card', getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1')],
  ])(
    'reads %s at most twice for a series of events, the last time after them all',
    async (_, queryKey) => {
      const queryClient = createQueryClient({ retry: false });
      let state = 'before';
      const answers: (() => void)[] = [];
      const queryFn = vi.fn(() => {
        const read = state;
        return new Promise<string>((resolve) => {
          answers.push(() => {
            resolve(read);
          });
        });
      });
      const observer = new QueryObserver<string>(queryClient, {
        queryKey,
        queryFn,
        initialData: 'before',
        staleTime: Infinity,
      });
      const stop = observer.subscribe(() => undefined);
      try {
        applyTaskUpdated(queryClient, updated);
        await vi.waitFor(() => {
          expect(queryFn).toHaveBeenCalledTimes(1);
        });
        for (let i = 0; i < 20; i += 1) applyTaskUpdated(queryClient, updated);
        state = 'after';
        // Every event has been handled by now, and the first read is still running.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(queryFn).toHaveBeenCalledTimes(1);

        answers[0]!();
        await vi.waitFor(() => {
          expect(queryFn).toHaveBeenCalledTimes(2);
        });
        answers[1]!();
        await vi.waitFor(() => {
          expect(observer.getCurrentResult()).toMatchObject({ data: 'after', fetchStatus: 'idle' });
        });
        expect(queryFn).toHaveBeenCalledTimes(2);
      } finally {
        stop();
      }
    },
  );

  it('reads an open list again for an event after the previous refresh has ended', async () => {
    const queryClient = createQueryClient({ retry: false });
    let state = 'first';
    const observer = new QueryObserver<string>(queryClient, {
      queryKey: getTaskListMineQueryKey('team'),
      queryFn: () => Promise.resolve(state),
      initialData: 'before',
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      applyTaskUpdated(queryClient, updated);
      await connectionMocks.runCatchUp.mock.results[0]!.value;
      expect(observer.getCurrentResult().data).toBe('first');

      state = 'second';
      applyTaskUpdated(queryClient, updated);
      await connectionMocks.runCatchUp.mock.results[1]!.value;
      expect(observer.getCurrentResult().data).toBe('second');
    } finally {
      stop();
    }
  });
});

describe('applyTaskUpdated during a catch-up', () => {
  it('counts as running until the replacement refetch has its data', async () => {
    const queryClient = createQueryClient({ retry: false });
    const answer = Promise.withResolvers<{ fresh: boolean }>();
    const observer = new QueryObserver(queryClient, {
      queryKey: getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
      queryFn: () => answer.promise,
      initialData: { fresh: false },
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      applyTaskUpdated(queryClient, {
        workspaceSlug: 'team',
        task: { key: 'WEB-1', projectKey: 'WEB', title: 'Updated', status: 'IN_PROGRESS' },
        version: 3,
      });
      expect(connectionMocks.runCatchUp).toHaveBeenCalledOnce();
      let settled = false;
      const running = (connectionMocks.runCatchUp.mock.results[0]!.value as Promise<void>).then(
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().fetchStatus).toBe('fetching');
      });
      expect(settled).toBe(false);

      answer.resolve({ fresh: true });
      await running;
      expect(observer.getCurrentResult().data).toEqual({ fresh: true });
    } finally {
      stop();
    }
  });
});

describe('subscribeToTaskRealtime', () => {
  it('listens to task:updated until unsubscribed', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getTaskListQueryKey('team', 'WEB');
    queryClient.setQueryData(listKey, { cached: true });

    const unsubscribe = subscribeToTaskRealtime(queryClient, fakeSocket());
    expect(socketMocks.count()).toBe(1);

    socketMocks.emit(TASK_UPDATED_EVENT, {
      workspaceSlug: 'team',
      task: { key: 'WEB-1', projectKey: 'WEB', title: 'Updated', status: 'IN_PROGRESS' },
      version: 3,
    });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    });

    unsubscribe();
    expect(socketMocks.count()).toBe(0);
  });
});
