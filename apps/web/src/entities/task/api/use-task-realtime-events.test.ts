import { QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  type BoardResponse,
  type BoardTask,
  TASK_MOVED_EVENT,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TASK_UPDATED_EVENT,
} from '@app/contracts';
import {
  createQueryClient,
  getBoardColumnListQueryKey,
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListMineQueryKey,
  getTaskListQueryKey,
  type AppSocket,
} from '@/shared/api';
import {
  applyBoardColumnsChanged,
  applyTaskMoved,
  applyTaskUpdated,
  subscribeToTaskRealtime,
} from './use-task-realtime-events';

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

describe('applyTaskMoved (UL-299)', () => {
  const taskId = '019a8f00-0000-7000-8000-000000000001';
  const todoId = '019a8f00-0000-7000-8000-00000000000a';
  const doneId = '019a8f00-0000-7000-8000-00000000000b';
  const boardKey = getBoardGetQueryKey('team', 'WEB');
  const moved = {
    workspaceSlug: 'team',
    projectKey: 'WEB',
    taskId,
    taskKey: 'WEB-1',
    columnId: doneId,
    position: 'a0',
    version: 4,
  };

  function boardWith(column: 'todo' | 'done', version: number): BoardResponse {
    const task: BoardTask = {
      id: taskId,
      key: 'WEB-1',
      number: 1,
      title: 'Task 1',
      position: 'a0',
      priority: 'MEDIUM',
      assignee: null,
      dueAt: null,
      blockedReason: null,
      version,
    };
    return {
      columns: [
        {
          id: todoId,
          name: 'To do',
          category: 'TODO',
          position: 'a0',
          tasks: column === 'todo' ? [task] : [],
        },
        {
          id: doneId,
          name: 'Done',
          category: 'DONE',
          position: 'a1',
          tasks: column === 'done' ? [task] : [],
        },
      ],
    };
  }

  /** The board as an open page holds it, already read; `queryFn` counts the reads after that. */
  function openBoard(initialData: BoardResponse, answer: () => Promise<BoardResponse>) {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi.fn(answer);
    const observer = new QueryObserver<BoardResponse>(queryClient, {
      queryKey: boardKey,
      queryFn,
      initialData,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    return { queryClient, queryFn, observer, stop };
  }

  it('moves the card on the open board without a request', () => {
    const { queryClient, queryFn, observer, stop } = openBoard(boardWith('todo', 3), () =>
      Promise.resolve(boardWith('done', 4)),
    );

    applyTaskMoved(queryClient, moved);

    expect(observer.getCurrentResult().data).toEqual(boardWith('done', 4));
    expect(queryFn).not.toHaveBeenCalled();
    expect(connectionMocks.runCatchUp).not.toHaveBeenCalled();
    stop();
  });

  it('drops the echo of a move the board already shows, and an older event', () => {
    const shown = boardWith('done', 4);
    const { queryClient, queryFn, observer, stop } = openBoard(shown, () => Promise.resolve(shown));

    applyTaskMoved(queryClient, moved);
    applyTaskMoved(queryClient, { ...moved, columnId: todoId, version: 3 });

    expect(observer.getCurrentResult().data).toBe(shown);
    expect(queryFn).not.toHaveBeenCalled();
    stop();
  });

  it.each([
    ['a task', { taskId: '019a8f00-0000-7000-8000-000000000009' }],
    ['a column', { columnId: '019a8f00-0000-7000-8000-000000000009' }],
  ])('reads the board again for %s it does not hold', async (_name, change) => {
    const fresh = boardWith('done', 9);
    const { queryClient, queryFn, observer, stop } = openBoard(boardWith('todo', 3), () =>
      Promise.resolve(fresh),
    );

    applyTaskMoved(queryClient, { ...moved, ...change });
    await connectionMocks.runCatchUp.mock.results[0]!.value;

    expect(queryFn).toHaveBeenCalledOnce();
    expect(observer.getCurrentResult().data).toEqual(fresh);
    stop();
  });

  it('reads the board once more for a series of events that skip versions', async () => {
    const reads: ((board: BoardResponse) => void)[] = [];
    const { queryClient, queryFn, observer, stop } = openBoard(
      boardWith('todo', 3),
      () => new Promise((resolve) => reads.push(resolve)),
    );

    applyTaskMoved(queryClient, { ...moved, version: 5 });
    expect(observer.getCurrentResult().data?.columns[1]?.tasks[0]).toMatchObject({ version: 3 });
    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledOnce();
    });
    for (let version = 7; version < 47; version += 2) {
      applyTaskMoved(queryClient, { ...moved, version });
    }
    reads[0]!(boardWith('done', 5));
    await vi.waitFor(() => {
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
    reads[1]!(boardWith('done', 45));
    await Promise.all(connectionMocks.runCatchUp.mock.results.map(({ value }) => value as unknown));

    expect(observer.getCurrentResult().data).toEqual(boardWith('done', 45));
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('reads the board again when it is still loading: that read may predate the move', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi
      .fn<() => Promise<BoardResponse>>()
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue(boardWith('done', 4));
    const observer = new QueryObserver<BoardResponse>(queryClient, { queryKey: boardKey, queryFn });
    const stop = observer.subscribe(() => undefined);
    expect(queryFn).toHaveBeenCalledOnce();

    applyTaskMoved(queryClient, moved);
    await connectionMocks.runCatchUp.mock.results[0]!.value;

    expect(observer.getCurrentResult().data).toEqual(boardWith('done', 4));
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps the move when the read under way is cancelled', async () => {
    const { queryClient, observer, stop } = openBoard(
      boardWith('todo', 3),
      () => new Promise(() => undefined),
    );
    void observer.refetch();
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');

    applyTaskMoved(queryClient, moved);
    // What `task:updated` of the same move does before it reads the board again.
    await queryClient.cancelQueries({ queryKey: boardKey });

    expect(observer.getCurrentResult().data).toEqual(boardWith('done', 4));
    stop();
  });

  it('does not make a board fresh that has to be read again', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(boardKey, boardWith('todo', 3));
    await queryClient.invalidateQueries({ queryKey: boardKey });

    applyTaskMoved(queryClient, moved);

    expect(queryClient.getQueryData(boardKey)).toEqual(boardWith('done', 4));
    const query = queryClient.getQueryCache().find({ queryKey: boardKey });
    expect(query?.isStaleByTime(30_000)).toBe(true);
  });

  it('asks the server instead of clearing the error of a board whose last read failed', async () => {
    const { queryClient, queryFn, observer, stop } = openBoard(boardWith('todo', 3), () =>
      Promise.reject(new Error('down')),
    );
    await observer.refetch();
    expect(observer.getCurrentResult().status).toBe('error');

    applyTaskMoved(queryClient, moved);
    expect(observer.getCurrentResult().status).toBe('error');
    await connectionMocks.runCatchUp.mock.results[0]!.value;

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().status).toBe('error');
    stop();
  });

  it('touches neither another board nor one nobody has opened, and ignores a bad payload', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const other = boardWith('todo', 3);
    const queryClient = createQueryClient({ retry: false });
    for (const key of [getBoardGetQueryKey('team', 'APP'), getBoardGetQueryKey('other', 'WEB')]) {
      queryClient.setQueryData(key, other);
    }

    applyTaskMoved(queryClient, moved);
    applyTaskMoved(queryClient, { ...moved, projectKey: 'APP', version: '4' });

    expect(queryClient.getQueryData(getBoardGetQueryKey('team', 'APP'))).toBe(other);
    expect(queryClient.getQueryData(getBoardGetQueryKey('other', 'WEB'))).toBe(other);
    expect(queryClient.getQueryCache().find({ queryKey: boardKey })).toBeUndefined();
    expect(connectionMocks.runCatchUp).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('applyBoardColumnsChanged (UL-299)', () => {
  it('reads the board and the column list of that project again', async () => {
    const queryClient = createQueryClient({ retry: false });
    const own = [getBoardGetQueryKey('team', 'WEB'), getBoardColumnListQueryKey('team', 'WEB')];
    const others = [getBoardGetQueryKey('team', 'APP'), getTaskListQueryKey('team', 'WEB')];
    for (const key of [...own, ...others]) queryClient.setQueryData(key, { cached: true });

    applyBoardColumnsChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });
    await connectionMocks.runCatchUp.mock.results[0]!.value;

    for (const key of own) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of others) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    applyBoardColumnsChanged(createQueryClient({ retry: false }), { workspaceSlug: 'team' });
    expect(connectionMocks.runCatchUp).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('subscribeToTaskRealtime', () => {
  it('listens to the task and board events until unsubscribed', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getTaskListQueryKey('team', 'WEB');
    queryClient.setQueryData(listKey, { cached: true });

    const unsubscribe = subscribeToTaskRealtime(queryClient, fakeSocket());
    expect([...socketMocks.listeners.keys()].sort()).toEqual(
      [
        TASK_UPDATED_EVENT,
        TASK_MOVED_EVENT,
        BOARD_COLUMNS_CHANGED_EVENT,
        TASK_PULL_REQUESTS_CHANGED_EVENT,
      ].sort(),
    );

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
