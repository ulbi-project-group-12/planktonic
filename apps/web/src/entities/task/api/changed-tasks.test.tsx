import { type QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BoardColumn,
  type BoardResponse,
  type BoardTask,
  type ListTasksResponse,
  type TaskResponse,
} from '@app/contracts';
import {
  ApiError,
  boardGet,
  createQueryClient,
  keepRefusedDataOut,
  taskGetByKey,
  taskList,
} from '@/shared/api';
import { leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { MAX_PARALLEL_TASK_READS, MAX_WAITING_TASK_READS } from './changed-tasks';
import { EVENT_READ_SPREAD_MS, eventReadWait, refreshTaskQuery } from './refresh-task-query';
import { isRefusal, taskKeys, useBoard, useTasks } from './tasks';
import {
  applyBoardColumnsChanged,
  applyTaskMoved,
  applyTaskUpdated,
} from './use-task-realtime-events';

const catchUps = vi.hoisted(() => ({ running: 0 }));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  boardGet: vi.fn(),
  taskGetByKey: vi.fn(),
  taskList: vi.fn(),
  runCatchUp: async (task: () => Promise<void>) => {
    catchUps.running += 1;
    await task();
    catchUps.running -= 1;
  },
}));

const SLUG = 'team';
const KEY = 'WEB';
const boardKey = taskKeys.board(SLUG, KEY);
const listKey = taskKeys.list(SLUG, KEY);
const PEOPLE = [null, { id: 'ann', name: 'Ann' }, { id: 'bob', name: 'Bob' }];
const uuid = (kind: string, n: number) =>
  `0198e99f-5b4d-7b3f-b58f-${kind}${String(n).padStart(11, '0')}`;
const COLUMNS: BoardColumn[] = [
  { id: uuid('c', 0), name: 'To do', category: 'TODO' },
  { id: uuid('c', 1), name: 'In progress', category: 'IN_PROGRESS' },
  // Two columns of one category: the status of an event does not name the column.
  { id: uuid('c', 2), name: 'Testing', category: 'IN_PROGRESS' },
];

/** What the api holds of a task. */
interface Stored {
  number: number;
  version: number;
  title: string;
  person: number;
  blockedReason: string | null;
  column: number;
  rank: number;
}

type ShownCard = BoardTask & { placedVersion?: number };

const keyOf = (number: number) => `${KEY}-${String(number)}`;
const positionOf = (rank: number) => `a${rank.toFixed(12).padStart(20, '0')}`;

/** The api of one project: every change gives the task its next version. */
function createServer(count: number) {
  const tasks = new Map<number, Stored>();
  /** Every version of every task, to tell what a card of that version may show. */
  const history = new Map<string, Stored>();
  const save = (task: Stored) => {
    tasks.set(task.number, task);
    history.set(`${String(task.number)}@${String(task.version)}`, { ...task });
  };
  const endOf = (column: number) =>
    1 + Math.max(0, ...[...tasks.values()].filter((t) => t.column === column).map((t) => t.rank));
  const create = (column = 0) => {
    const number = tasks.size + 1;
    save({
      number,
      version: 1,
      title: `Task ${String(number)}, version 1`,
      person: 0,
      blockedReason: null,
      column,
      rank: endOf(column),
    });
    return number;
  };
  for (let n = 0; n < count; n += 1) create(n % COLUMNS.length);
  const change = (number: number, fields: Partial<Stored>) => {
    const task = tasks.get(number)!;
    save({ ...task, ...fields, version: task.version + 1 });
  };
  const cardOf = (task: Stored): BoardTask => ({
    id: uuid('a', task.number),
    key: keyOf(task.number),
    number: task.number,
    title: task.title,
    position: positionOf(task.rank),
    priority: 'MEDIUM',
    assignee: PEOPLE[task.person] ?? null,
    dueAt: null,
    blockedReason: task.blockedReason,
    version: task.version,
  });
  const rowOf = (task: Stored): TaskResponse => {
    const { id, key, number, title, assignee, blockedReason, version } = cardOf(task);
    const column = COLUMNS[task.column]!;
    return {
      ...{ id, key, number, title, assignee, blockedReason, version, column },
      status: column.category,
      description: '',
      author: { id: 'ann', name: 'Ann' },
      createdAt: '2026-12-30T10:00:00.000Z',
      priority: 'MEDIUM',
      dueAt: null,
    };
  };
  return {
    tasks,
    history,
    create,
    endOf,
    change,
    /** A new title: the simplest change that `task:updated` tells of. */
    rename: (number: number) => {
      const version = tasks.get(number)!.version + 1;
      change(number, { title: `Task ${String(number)}, version ${String(version)}` });
    },
    cardOf,
    board: (): BoardResponse => ({
      columns: COLUMNS.map((column, index) => ({
        ...column,
        position: `a${String(index)}`,
        tasks: [...tasks.values()]
          .filter((task) => task.column === index)
          .sort((a, b) => a.rank - b.rank)
          .map(cardOf),
      })),
    }),
    list: (): ListTasksResponse => [...tasks.values()].map(rowOf),
    /** The single-task answer has what the list leaves out. */
    task: (number: number): TaskResponse => ({
      ...rowOf(tasks.get(number)!),
      checklist: [],
      files: [],
      thread: null,
      sourceMessage: null,
    }),
    updated: (number: number) => {
      const task = tasks.get(number)!;
      return {
        workspaceSlug: SLUG,
        task: {
          key: keyOf(number),
          projectKey: KEY,
          title: task.title,
          status: COLUMNS[task.column]!.category,
        },
        version: task.version,
      };
    },
    moved: (number: number) => {
      const task = tasks.get(number)!;
      return {
        workspaceSlug: SLUG,
        projectKey: KEY,
        taskId: uuid('a', number),
        taskKey: keyOf(number),
        columnId: COLUMNS[task.column]!.id,
        position: positionOf(task.rank),
        version: task.version,
      };
    },
  };
}

interface Request {
  kind: 'board' | 'list' | 'task';
  number: number;
  /** The answer as the server would give it now. */
  read: () => unknown;
  resolve: (answer: unknown) => void;
  reject: (error: Error) => void;
}

const refusal = () => new ApiError(403, { code: 'task.read_forbidden' });
const unavailable = () => new ApiError(503, { code: 'server.internal' });

/** Lets promises run, and `ms` of the clock pass. */
const pass = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function setUp(count: number) {
  const server = createServer(count);
  const requests: Request[] = [];
  const asked: string[] = [];
  const ask = <T,>(kind: Request['kind'], number: number, read: () => T, signal?: AbortSignal) =>
    new Promise<T>((resolve, reject) => {
      const request: Request = {
        kind,
        number,
        read,
        resolve: resolve as (answer: unknown) => void,
        reject,
      };
      asked.push(kind === 'task' ? keyOf(number) : kind);
      requests.push(request);
      signal?.addEventListener('abort', () => {
        if (requests.includes(request)) requests.splice(requests.indexOf(request), 1);
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  vi.mocked(boardGet).mockImplementation((_slug, _key, options) =>
    ask('board', 0, server.board, options?.signal ?? undefined),
  );
  vi.mocked(taskList).mockImplementation((_slug, _key, options) =>
    ask('list', 0, server.list, options?.signal ?? undefined),
  );
  vi.mocked(taskGetByKey).mockImplementation((_slug, _key, taskKey) => {
    const number = Number(taskKey.split('-')[1]);
    return ask('task', number, () => server.task(number));
  });
  const queryClient: QueryClient = createQueryClient({ retry: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const answer = async (request = requests[0], given?: unknown) => {
    if (!request) throw new Error('nothing was asked');
    requests.splice(requests.indexOf(request), 1);
    if (given instanceof Error) request.reject(given);
    else request.resolve(given ?? request.read());
    await pass();
  };
  const cards = () => {
    const board = queryClient.getQueryData<BoardResponse>(boardKey);
    return board?.columns.flatMap(({ tasks }) => tasks) ?? [];
  };
  return {
    server,
    requests,
    asked,
    queryClient,
    answer,
    openBoard: () => renderHook(() => useBoard(SLUG, KEY), { wrapper }),
    openList: () => renderHook(() => useTasks(SLUG, KEY), { wrapper }),
    cards,
    card: (number: number) => cards().find(({ key }) => key === keyOf(number)),
    row: (number: number) =>
      queryClient
        .getQueryData<ListTasksResponse>(listKey)
        ?.find(({ key }) => key === keyOf(number)),
    hear: async (...events: object[]) => {
      act(() => {
        for (const event of events) {
          if ('position' in event) applyTaskMoved(queryClient, event);
          else applyTaskUpdated(queryClient, event);
        }
      });
      await pass();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  startTestSession();
  catchUps.running = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A board and, if asked, a list of `count` tasks, loaded; `asked` counts from here on. */
async function open(count: number, { list = false, board = true } = {}) {
  const app = setUp(count);
  const views = [...(board ? [app.openBoard()] : []), ...(list ? [app.openList()] : [])];
  await pass();
  while (app.requests.length > 0) await app.answer();
  app.asked.length = 0;
  return { ...app, views };
}

const wait = (ms: number) => vi.spyOn(eventReadWait, 'draw').mockReturnValue(ms);

describe('a changed task on the open list and board (UL-909)', () => {
  it('reaches both with one read of the task and none of the list or the board', async () => {
    const { server, asked, answer, hear, card, row } = await open(3, { list: true });
    server.change(2, { title: 'New title', person: 1, blockedReason: 'Waits' });

    await hear(server.updated(2));
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(card(2)).toEqual(server.cardOf(server.tasks.get(2)!));
    // Without what only the single-task answer has.
    expect(row(2)).toEqual(server.list()[1]);
    expect(asked).toEqual(['WEB-2']);
  });

  it('puts a new task into the list by its number', async () => {
    const { server, asked, answer, hear, queryClient } = await open(2, {
      list: true,
      board: false,
    });
    server.create();
    server.create();

    // The later one is answered first.
    await hear(server.updated(4), server.updated(3));
    await answer();
    await answer();

    expect(queryClient.getQueryData(listKey)).toEqual(server.list());
    expect(asked).toEqual(['WEB-4', 'WEB-3']);
  });

  it('asks nothing for an event the board already shows, nor for a move to another column', async () => {
    const { server, asked, hear, card } = await open(3);
    const old = server.updated(1);
    server.change(1, { column: 1, rank: 9 });

    await hear(old, server.moved(1), server.updated(1), server.moved(1));
    await pass(EVENT_READ_SPREAD_MS);

    expect(card(1)).toEqual(server.cardOf(server.tasks.get(1)!));
    expect(asked).toEqual([]);
  });

  it('shares one more read among the changes heard during a read, and needs none for those it has', async () => {
    const { server, requests, asked, answer, hear, card } = await open(1);
    server.rename(1);
    await hear(server.updated(1));
    const early = requests[0]!.read();
    server.rename(1);
    await hear(server.updated(1), server.updated(1));
    expect(asked).toEqual(['WEB-1']);

    await answer(requests[0], early);
    expect(asked).toEqual(['WEB-1', 'WEB-1']);
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(card(1)?.title).toBe('Task 1, version 3');
    expect(asked).toEqual(['WEB-1', 'WEB-1']);
  });

  it('keeps the task it has read when an older read of the whole is answered later', async () => {
    const { server, requests, answer, hear, card, row, queryClient } = await open(2, {
      list: true,
    });
    act(() => {
      void queryClient.invalidateQueries();
    });
    await pass();
    const [board, list] = requests.map((request) => ({ request, old: request.read() }));
    server.rename(1);
    server.create();
    await hear(server.updated(1), server.updated(3));
    const reads = requests.filter(({ kind }) => kind === 'task');
    for (const read of reads) await answer(read);
    expect(card(1)?.version).toBe(2);

    await answer(board!.request, board!.old);
    await answer(list!.request, list!.old);

    expect(card(1)?.title).toBe('Task 1, version 2');
    expect(row(1)?.title).toBe('Task 1, version 2');
    expect(row(3)?.title).toBe('Task 3, version 1');
  });

  it('keeps the task it has read when the read of the whole under way is cancelled', async () => {
    const { server, requests, answer, hear, card, queryClient } = await open(1);
    act(() => {
      void queryClient.invalidateQueries();
    });
    await pass();
    server.rename(1);
    await hear(server.updated(1));
    await answer(requests.find(({ kind }) => kind === 'task'));

    await act(() => queryClient.cancelQueries());

    expect(card(1)?.version).toBe(2);
    // And the board is still to be read.
    const query = queryClient.getQueryCache().find({ queryKey: boardKey });
    expect(query?.isStaleByTime(30_000)).toBe(true);
  });

  it('takes a move that comes during the read of an earlier change', async () => {
    const { server, requests, answer, hear, card } = await open(1);
    server.rename(1);
    await hear(server.updated(1));
    const early = requests[0]!.read();
    server.change(1, { rank: 7 });
    await hear(server.moved(1));

    await answer(requests[0], early);
    // The place is there at once; the task is asked for again, for it may have been an edit too.
    expect(card(1)).toMatchObject({ title: 'Task 1, version 2', placedVersion: 3 });
    await answer();

    expect(card(1)).toEqual(server.cardOf(server.tasks.get(1)!));
  });

  it.each([
    ['while the task is read', true],
    ['before task:updated', false],
  ])('takes an edit whose version comes in a repeated task:moved %s', async (_name, isReading) => {
    const { server, requests, asked, answer, hear, card, row } = await open(1, {
      // Alone, the board has no read of the list to profit from.
      list: isReading,
    });
    server.rename(1);
    if (isReading) await hear(server.updated(1));
    await hear(server.moved(1), server.updated(1));

    while (requests.length > 0) await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(card(1)).toEqual(server.cardOf(server.tasks.get(1)!));
    if (isReading) expect(row(1)?.title).toBe('Task 1, version 2');
    expect(asked).toEqual(['WEB-1']);
  });

  it('takes the place from a task:moved that comes after task:updated of its version', async () => {
    const { server, asked, answer, hear, queryClient } = await open(4);
    server.change(1, { rank: 9 });
    await hear(server.updated(1));
    await answer();
    await hear(server.moved(1));
    await pass(EVENT_READ_SPREAD_MS);

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(asked).toEqual(['WEB-1']);
  });

  it('reads the board when the task read is one version past a place no task:updated named', async () => {
    const { server, asked, answer, hear, queryClient } = await open(1);
    server.rename(1);
    server.change(1, { rank: 7 });
    // The rename was missed: the event of the move skips a version, and the task is asked for.
    await hear(server.moved(1));
    // A further move inside the column, not heard of: nothing but its version tells of it.
    server.change(1, { rank: 9 });
    await answer();
    await pass(EVENT_READ_SPREAD_MS);
    await answer();

    expect(asked).toEqual(['WEB-1', 'board']);
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
  });

  it('marks a closed board and list stale without asking', async () => {
    const { server, views, asked, hear, queryClient } = await open(1, { list: true });
    for (const { unmount } of views) unmount();
    server.rename(1);

    await hear(server.updated(1));
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toEqual([]);
    for (const queryKey of [boardKey, listKey]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
  });

  it('writes the answer into a board closed during the read, and into one opened again', async () => {
    const { server, views, asked, answer, hear, card, openBoard } = await open(1);
    server.rename(1);
    await hear(server.updated(1));
    views[0]!.unmount();
    const { result } = openBoard();

    await answer();

    expect(card(1)?.version).toBe(2);
    expect(result.current.data?.columns[0]?.tasks[0]?.version).toBe(2);
    expect(asked).toEqual(['WEB-1']);
  });
});

describe('the whole read after an event (UL-909)', () => {
  it('waits for the drawn time and is one for a series of events', async () => {
    const { server, asked, answer, hear, queryClient } = await open(1);
    const draw = wait(2_000);
    server.create();
    await hear(server.updated(2));
    await pass(1_500);
    server.create();
    await hear(server.updated(3));
    act(() => {
      applyBoardColumnsChanged(queryClient, { workspaceSlug: SLUG, projectKey: KEY });
    });

    await pass(499);
    expect(asked).toEqual([]);
    await pass(1);
    expect(asked).toEqual(['board']);
    await answer();

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    await pass(EVENT_READ_SPREAD_MS);
    expect(asked).toEqual(['board']);
    expect(draw).toHaveBeenCalledOnce();
  });

  it('draws a time from 0 to 3 seconds', () => {
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.5);
    expect([eventReadWait.draw(), eventReadWait.draw()]).toEqual([0, 1_500]);
    expect(EVENT_READ_SPREAD_MS).toBe(3_000);
  });

  it('reads the board for a new status: the task does not say where in the column it stands', async () => {
    const { server, asked, answer, hear, queryClient } = await open(4);
    wait(1_000);
    // Two columns of one category: the event alone does not tell that the column is another one.
    server.change(2, { column: 2, rank: server.endOf(2) });
    await hear(server.updated(2));
    await answer();
    await pass(1_000);
    await answer();
    // Of another category: the task is not asked for at all.
    server.change(2, { column: 0, rank: server.endOf(0) });
    await hear(server.updated(2));
    await pass(1_000);
    await answer();

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(asked).toEqual(['WEB-2', 'board', 'board']);
  });

  it('is not needed when task:moved comes after task:updated of the same move', async () => {
    const { server, asked, hear, queryClient } = await open(3);
    wait(1_000);
    server.change(1, { column: 1, rank: server.endOf(1) });

    await hear(server.updated(1));
    await pass(500);
    await hear(server.moved(1));
    await pass(EVENT_READ_SPREAD_MS);

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(asked).toEqual([]);
  });

  it('reads the board after a skipped version: the card may have been moved inside its column', async () => {
    const { server, asked, answer, hear, queryClient } = await open(4);
    wait(1_000);
    // The event of this one is lost.
    server.change(1, { rank: 9 });
    server.rename(1);
    await hear(server.updated(1));
    await answer();
    // Nothing half-known is shown meanwhile.
    await pass(1_000);
    await answer();

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(asked).toEqual(['WEB-1', 'board']);
  });

  it('reads the task alone after a move that skips a version', async () => {
    const { server, asked, answer, hear, queryClient } = await open(4);
    // The description: no event tells of it.
    server.change(1, {});
    server.change(1, { rank: 9 });
    await hear(server.moved(1));
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(asked).toEqual(['WEB-1']);
  });

  it('does not wait for the own save of the person, and takes the waiting read with it', async () => {
    const { server, asked, answer, hear, queryClient } = await open(1);
    wait(2_000);
    server.create();
    await hear(server.updated(2));
    act(() => {
      // The data cannot tell that it has this one, so its wait would end with a read.
      applyBoardColumnsChanged(queryClient, { workspaceSlug: SLUG, projectKey: KEY });
      void refreshTaskQuery(queryClient, boardKey);
    });
    await pass();
    expect(asked).toEqual(['board']);
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toEqual(['board']);
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
  });

  it('is not lost when the board is closed during the wait, opened again or not', async () => {
    const { server, views, asked, answer, hear, queryClient, openBoard } = await open(1);
    wait(2_000);
    server.create();
    await hear(server.updated(2));
    views[0]!.unmount();
    await pass(500);

    // Opened during the wait it reads at once, and the end of the wait has nothing to add.
    const { unmount } = openBoard();
    await pass();
    expect(asked).toEqual(['board']);
    await answer();
    await pass(EVENT_READ_SPREAD_MS);
    expect(asked).toEqual(['board']);

    server.create();
    await hear(server.updated(3));
    unmount();
    await pass(EVENT_READ_SPREAD_MS);
    expect(asked).toEqual(['board']);
    openBoard();
    await pass();
    await answer();
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
  });

  it('is not started for a closed board: the next visit reads it, once', async () => {
    const { views, asked, answer, queryClient, openBoard } = await open(1);
    wait(1_000);
    views[0]!.unmount();
    act(() => {
      applyBoardColumnsChanged(queryClient, { workspaceSlug: SLUG, projectKey: KEY });
    });
    await pass();
    openBoard();
    await pass();
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toEqual(['board']);
  });

  it('serves the changes of other tasks too: they are not read one by one meanwhile', async () => {
    const { server, asked, answer, hear, queryClient } = await open(2);
    wait(1_000);
    server.create();
    await hear(server.updated(3));
    server.rename(1);
    await hear(server.updated(1));
    await pass(1_000);
    await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toEqual(['board']);
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
  });

  it('goes with the query when that leaves the cache', async () => {
    const { server, asked, hear, queryClient } = await open(1);
    wait(2_000);
    server.create();
    await hear(server.updated(2));

    act(() => {
      queryClient.removeQueries({ queryKey: boardKey });
    });

    expect(vi.getTimerCount()).toBe(0);
    await pass(EVENT_READ_SPREAD_MS);
    expect(asked).toEqual([]);
  });

  it('comes once after a failed read of the task, and does not repeat itself', async () => {
    const { server, asked, answer, hear, queryClient } = await open(1, { list: true });
    server.rename(1);
    await hear(server.updated(1));
    await answer(undefined, unavailable());
    await pass(EVENT_READ_SPREAD_MS);
    expect([...asked].sort()).toEqual(['WEB-1', 'board', 'list']);
    await answer(undefined, unavailable());
    await answer(undefined, unavailable());
    await pass(10 * EVENT_READ_SPREAD_MS);

    expect(asked).toHaveLength(3);
    expect(queryClient.getQueryState(boardKey)?.status).toBe('error');
  });

  it('counts as a catch-up while it reads, not while it waits; the read of a task counts', async () => {
    const { server, answer, hear } = await open(1);
    wait(1_000);
    server.rename(1);
    await hear(server.updated(1));
    expect(catchUps.running).toBe(1);
    await answer(undefined, unavailable());
    expect(catchUps.running).toBe(0);
    await pass(1_000);
    expect(catchUps.running).toBe(1);
    await answer();
    expect(catchUps.running).toBe(0);
  });
});

describe('"My work" after a change (UL-909)', () => {
  it('is read after the random wait, once for a series', async () => {
    const { server, hear, queryClient } = setUp(2);
    wait(2_000);
    const queryFn = vi.fn(() => Promise.resolve([]));
    const stop = new QueryObserver(queryClient, {
      queryKey: taskKeys.mine(SLUG),
      queryFn,
      initialData: [],
      staleTime: Infinity,
    }).subscribe(() => undefined);
    await hear(server.updated(1), server.updated(2));

    await pass(1_999);
    expect(queryFn).not.toHaveBeenCalled();
    await pass(1);
    expect(queryFn).toHaveBeenCalledOnce();
    stop();
  });
});

describe('many changed tasks at a time (UL-909)', () => {
  it('reads ten one by one, no more than the limit in parallel', async () => {
    const { server, requests, asked, answer, hear, queryClient } = await open(10, { list: true });
    for (let number = 1; number <= 10; number += 1) server.rename(number);
    await hear(...Array.from({ length: 10 }, (_, n) => server.updated(n + 1)));

    while (requests.length > 0) {
      expect(requests.length).toBeLessThanOrEqual(MAX_PARALLEL_TASK_READS);
      expect(catchUps.running).toBeGreaterThan(0);
      await answer();
    }
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toHaveLength(10);
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(queryClient.getQueryData(listKey)).toEqual(server.list());
    expect(catchUps.running).toBe(0);
  });

  it('reads the whole once instead of a long series', async () => {
    const count = 300;
    const { server, requests, asked, answer, hear, queryClient } = await open(count, {
      list: true,
    });
    for (let number = 1; number <= count; number += 1) server.rename(number);
    await hear(...Array.from({ length: count }, (_, n) => server.updated(n + 1)));
    while (requests.length > 0) await answer();
    await pass(EVENT_READ_SPREAD_MS);
    while (requests.length > 0) await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked.filter((what) => what === 'board')).toHaveLength(1);
    expect(asked.filter((what) => what === 'list')).toHaveLength(1);
    expect(asked.length).toBeLessThanOrEqual(2 + MAX_PARALLEL_TASK_READS + MAX_WAITING_TASK_READS);
    expect(queryClient.getQueryData(boardKey)).toEqual(server.board());
    expect(queryClient.getQueryData(listKey)).toEqual(server.list());
    expect(catchUps.running).toBe(0);
  });
});

describe('a changed task and lost access (UL-909)', () => {
  it('takes a refused task off at once and asks again without a wait', async () => {
    const { server, requests, asked, answer, hear, card, row, queryClient } = await open(2, {
      list: true,
    });
    wait(EVENT_READ_SPREAD_MS);
    const taskKey = taskKeys.detail(SLUG, KEY, 'WEB-1');
    queryClient.setQueryData(taskKey, server.task(1));
    // Reads asked before the refusal, by a refresh that is still under way.
    act(() => {
      void refreshTaskQuery(queryClient, boardKey);
      void refreshTaskQuery(queryClient, listKey);
    });
    await pass();
    const old = [...requests];
    server.rename(1);
    await hear(server.updated(1));

    await answer(requests.at(-1), refusal());

    expect([card(1), row(1)]).toEqual([undefined, undefined]);
    expect(card(2)).toBeDefined();
    expect(queryClient.getQueryData(taskKey)).toBeUndefined();
    // Their answers come to nobody.
    for (const { resolve, read } of old) resolve(read());
    await pass();
    expect([card(1), row(1)]).toEqual([undefined, undefined]);
    expect(asked).toEqual(['board', 'list', 'WEB-1', 'board', 'list']);

    // A read asked after the refusal shows it again.
    while (requests.length > 0) await answer();
    expect(card(1)?.version).toBe(2);
    expect(row(1)?.version).toBe(2);
  });

  it('keeps the error of a failed board when a refused task leaves it', async () => {
    const { server, requests, answer, hear, card, queryClient } = await open(1, { list: true });
    act(() => {
      void queryClient.invalidateQueries({ queryKey: boardKey });
    });
    await pass();
    server.rename(1);
    await hear(server.updated(1));
    await answer(requests[0], unavailable());
    expect(card(1)).toBeDefined();

    await answer(
      requests.find(({ kind }) => kind === 'task'),
      refusal(),
    );

    expect(card(1)).toBeUndefined();
    expect(queryClient.getQueryState(boardKey)?.status).toBe('error');
  });

  it('writes nothing into a board or list the server has refused meanwhile', async () => {
    const { server, requests, answer, hear, queryClient } = await open(1, { list: true });
    const stop = keepRefusedDataOut(queryClient, { covers: () => true, refuses: isRefusal });
    server.rename(1);
    await hear(server.updated(1));
    const task = requests[0]!;
    act(() => {
      void queryClient.invalidateQueries();
    });
    await pass();
    for (const request of requests.filter(({ kind }) => kind !== 'task')) {
      await answer(request, refusal());
    }

    await answer(task);

    for (const queryKey of [boardKey, listKey]) {
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        data: undefined,
      });
    }
    stop();
  });

  it('does not make a failed board look right with one task written into it', async () => {
    const { server, requests, answer, hear, row, queryClient } = await open(1, { list: true });
    wait(1_000);
    act(() => {
      void queryClient.invalidateQueries({ queryKey: boardKey });
    });
    await pass();
    await answer(requests[0], unavailable());
    server.rename(1);
    await hear(server.updated(1));

    await answer();

    expect(row(1)?.version).toBe(2);
    expect(queryClient.getQueryState(boardKey)?.status).toBe('error');
  });

  it('writes nothing into a board that was emptied: only its own read fills it', async () => {
    const { server, requests, answer, hear, queryClient } = await open(1);
    server.rename(1);
    await hear(server.updated(1));
    act(() => {
      void queryClient.resetQueries({ queryKey: boardKey });
    });
    await pass();

    await answer(requests.find(({ kind }) => kind === 'task'));

    expect(queryClient.getQueryData(boardKey)).toBeUndefined();
  });

  it.each([
    ['tasks', false],
    ['tasks and of the whole board', true],
  ])('drops the answers and the waiting reads of %s with the session', async (_name, isWhole) => {
    const { server, requests, asked, answer, hear, queryClient } = await open(8);
    wait(1_000);
    for (let number = 1; number <= 7; number += 1) server.rename(number);
    await hear(...Array.from({ length: 7 }, (_, n) => server.updated(n + 1)));
    if (isWhole) {
      server.create();
      await hear(server.updated(9));
    }
    expect(asked).toHaveLength(MAX_PARALLEL_TASK_READS);

    // The cache is kept here, which is worse than what the app does.
    await act(() => leaveFromAnotherTab());
    const before = queryClient.getQueryData(boardKey);
    while (requests.length > 0) await answer();
    await pass(EVENT_READ_SPREAD_MS);

    expect(asked).toHaveLength(MAX_PARALLEL_TASK_READS);
    expect(queryClient.getQueryData(boardKey)).toBe(before);
    expect(catchUps.running).toBe(0);
  });
});

/** The same numbers for the same seed (mulberry32). */
function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const STEPS = 40;

/**
 * Changes, events in any order, reads answered in any order with an old or a new state, own saves,
 * refusals, a lost connection and closed pages, against the plain server above.
 */
async function runInRandomOrder(seed: number) {
  const random = randomFrom(seed);
  // Every tenth has enough tasks to go past the limit of single reads.
  const count = seed % 10 === 0 ? MAX_PARALLEL_TASK_READS + MAX_WAITING_TASK_READS + 6 : 5;
  const app = await open(count, { list: true });
  const { server, requests, queryClient } = app;
  const [boardPage, listPage] = app.views;
  const pages = [
    { page: boardPage, open: app.openBoard },
    { page: listPage, open: app.openList },
  ];
  const stopDropping = keepRefusedDataOut(queryClient, { covers: () => true, refuses: isRefusal });
  vi.spyOn(eventReadWait, 'draw').mockImplementation(() => random(EVENT_READ_SPREAD_MS));
  const net = { isConnected: true, isMember: true };
  let events: object[] = [];
  /** The state of the server when a read was asked: its answer is of then or of any time later. */
  const early = new Map<Request, { answer: unknown; order: number }>();
  let order = 0;
  /** The refused tasks, with the order of the refusal: only a later read may show them. */
  const refused = new Map<string, number>();
  const newest = new Map<string, number>();

  const publish = (...news: object[]) => {
    if (net.isConnected && net.isMember) events.push(...news);
  };
  const someTask = () => 1 + random(server.tasks.size);
  const noteReads = () => {
    for (const request of requests) {
      if (early.has(request)) continue;
      order += 1;
      early.set(request, { answer: net.isMember ? request.read() : refusal(), order });
    }
  };
  const readAll = async () => {
    act(() => {
      // As the catch-up of a reconnect and `project:removed` do.
      for (const queryKey of [boardKey, listKey]) {
        void queryClient
          .cancelQueries({ queryKey })
          .then(() => queryClient.invalidateQueries({ queryKey }));
      }
    });
    await pass();
  };
  const answerOne = async (request: Request, isLast = false) => {
    const asked = early.get(request)!;
    const isEarly = !isLast && random(2) === 0;
    let given = isEarly ? asked.answer : net.isMember ? request.read() : refusal();
    if (!isLast && random(12) === 0) given = unavailable();
    order += 1;
    const shows = (key: string) =>
      request.kind === 'task' ? keyOf(request.number) === key : JSON.stringify(given).includes(key);
    if (isRefusal(given)) {
      if (request.kind === 'task') refused.set(keyOf(request.number), order);
    } else if (!(given instanceof Error)) {
      for (const [key, since] of refused) {
        if (asked.order > since && shows(key)) refused.delete(key);
      }
    }
    await app.answer(request, given);
  };

  const check = (step: string) => {
    const where = `seed ${String(seed)}, ${step}`;
    const board = queryClient.getQueryData<BoardResponse>(boardKey);
    const list = queryClient.getQueryData<ListTasksResponse>(listKey);
    const versionOf = (key: string, version: number) =>
      server.history.get(`${key.split('-')[1]!}@${String(version)}`)!;
    const hasFields = (shown: Omit<BoardTask, 'position'>) => {
      const known = server.cardOf(versionOf(shown.key, shown.version));
      const { title, assignee, blockedReason } = shown;
      expect({ title, assignee, blockedReason }, where).toEqual({
        title: known.title,
        assignee: known.assignee,
        blockedReason: known.blockedReason,
      });
      expect(refused.has(shown.key), `${where}: ${shown.key} was refused`).toBe(false);
    };
    const isNoOlder = (id: string, version: number) => {
      expect(version, `${where}: ${id}`).toBeGreaterThanOrEqual(newest.get(id) ?? 0);
      newest.set(id, version);
    };
    // A card is exactly what the server had at the versions it names: the fields and the place.
    for (const [index, { tasks }] of (board?.columns ?? []).entries()) {
      for (const card of tasks as ShownCard[]) {
        hasFields(card);
        const placed = card.placedVersion ?? card.version;
        const known = versionOf(card.key, placed);
        expect([index, card.position], where).toEqual([known.column, positionOf(known.rank)]);
        isNoOlder(`board ${card.key}`, card.version);
        isNoOlder(`place ${card.key}`, placed);
      }
      const positions = tasks.map(({ position }) => position);
      expect(positions, where).toEqual([...positions].sort());
    }
    for (const row of list ?? []) {
      hasFields(row);
      expect(row.column.id, where).toBe(COLUMNS[versionOf(row.key, row.version).column]!.id);
      isNoOlder(`list ${row.key}`, row.version);
    }
    expect(requests.filter(({ kind }) => kind === 'task').length, where).toBeLessThanOrEqual(
      MAX_PARALLEL_TASK_READS,
    );
    for (const queryKey of [boardKey, listKey]) {
      const { error, data } = queryClient.getQueryState(queryKey)!;
      if (isRefusal(error)) expect(data, where).toBeUndefined();
    }
  };

  /** Between two cards, or after them all, as the api places a moved card. */
  const move = (number: number) => {
    const column = random(COLUMNS.length);
    const isSameColumn = server.tasks.get(number)!.column === column;
    server.change(number, { column, rank: random(1_000_000) / 100_000 });
    publish(server.moved(number), ...(isSameColumn ? [] : [server.updated(number)]));
  };
  const steps: Record<string, () => Promise<void> | void> = {
    edit: () => {
      const number = someTask();
      const how = random(3);
      if (how === 0) server.rename(number);
      else if (how === 1) server.change(number, { person: random(PEOPLE.length) });
      else server.change(number, { blockedReason: random(2) === 0 ? null : 'Waits' });
      publish(server.updated(number));
    },
    editDescription: () => {
      server.change(someTask(), {});
    },
    move: () => {
      move(someTask());
    },
    // A repeated GitHub delivery tells of its move again, with the task as it is now (`publishMoves`).
    publishAgain: () => {
      const number = someTask();
      publish(server.moved(number), server.updated(number));
    },
    // From the task card: the end of the column, and no `task:moved`.
    setStatus: () => {
      const number = someTask();
      const { column } = server.tasks.get(number)!;
      const next = (column + 1 + random(COLUMNS.length - 1)) % COLUMNS.length;
      server.change(number, { column: next, rank: server.endOf(next) });
      publish(server.updated(number));
    },
    create: () => {
      publish(server.updated(server.create(random(COLUMNS.length))));
    },
    editMany: () => {
      if (count === 5) return;
      for (const number of server.tasks.keys()) {
        server.rename(number);
        publish(server.updated(number));
      }
    },
    hear: async () => {
      if (events.length === 0) return;
      const [event] = events.splice(random(events.length), 1);
      await app.hear(event!, ...(random(4) === 0 ? [event!] : []));
    },
    hearAll: async () => {
      await app.hear(...events.splice(0));
    },
    answer: async () => {
      if (requests.length > 0) await answerOne(requests[random(requests.length)]!);
    },
    wait: () => pass(random(2_000)),
    saveOwnMove: async () => {
      if (!net.isMember) return;
      const number = someTask();
      move(number);
      act(() => {
        applyTaskMoved(queryClient, server.moved(number));
        void refreshTaskQuery(queryClient, boardKey);
      });
      await pass();
    },
    saveOwnField: async () => {
      if (!net.isMember) return;
      const number = someTask();
      server.rename(number);
      publish(server.updated(number));
      act(() => {
        void queryClient.invalidateQueries({ queryKey: listKey });
        void queryClient.invalidateQueries({ queryKey: boardKey });
      });
      await pass();
    },
    changeAccess: async () => {
      if (random(3) > 0) return;
      net.isMember = !net.isMember;
      await readAll();
    },
    changeConnection: async () => {
      if (random(2) > 0) return;
      net.isConnected = !net.isConnected;
      if (net.isConnected) await readAll();
      else events = [];
    },
    openOrClose: async () => {
      const chosen = pages[random(pages.length)]!;
      chosen.page?.unmount();
      chosen.page = chosen.page ? undefined : chosen.open();
      await pass();
    },
  };
  const often = ['edit', 'move', 'hear', 'hear', 'hear', 'answer', 'answer', 'answer', 'wait'];
  const names = [...Object.keys(steps), ...often];
  noteReads();
  for (let step = 0; step < STEPS; step += 1) {
    const name = names[random(names.length)]!;
    await steps[name]!();
    noteReads();
    check(`step ${String(step)} ${name}`);
  }

  // What was lost for good is read by the app itself; nothing else is read for the test's sake.
  const hasLost = !net.isMember || !net.isConnected;
  net.isMember = true;
  net.isConnected = true;
  if (hasLost) await readAll();
  for (const chosen of pages) chosen.page ??= chosen.open();
  await steps.hearAll!();
  const drain = async () => {
    for (let round = 0; round < 3; round += 1) {
      noteReads();
      while (requests.length > 0) {
        await answerOne(requests[random(requests.length)]!, true);
        noteReads();
        check('draining');
      }
      await pass(EVENT_READ_SPREAD_MS);
    }
  };
  await drain();
  // A failed read says so on the page, with «Retry».
  const failed = [boardKey, listKey].filter(
    (queryKey) => queryClient.getQueryState(queryKey)?.status === 'error',
  );
  for (const queryKey of failed) void queryClient.invalidateQueries({ queryKey });
  await pass();
  await drain();

  const where = `seed ${String(seed)}, at the end`;
  /** The description is on neither, and a row does not show its place in the column. */
  const seen = (shown: { version: number }) => ({ ...shown, version: undefined });
  const boardOf = (board?: BoardResponse) => board?.columns.map(({ tasks }) => tasks.map(seen));
  expect(boardOf(queryClient.getQueryData(boardKey)), where).toEqual(boardOf(server.board()));
  const list = queryClient.getQueryData<ListTasksResponse>(listKey);
  expect(list?.map(seen), where).toEqual(server.list().map(seen));
  expect(requests, where).toEqual([]);
  expect(catchUps.running, where).toBe(0);
  for (const { page } of pages) page?.unmount();
  stopDropping();
  queryClient.clear();
  return { hasReadWhole: hasLost || failed.length > 0 };
}

describe('changed tasks in random order (UL-909)', () => {
  // More of them: `RANDOM_ORDER_SEEDS=2000 pnpm --filter @app/web test changed-tasks`.
  const seeds = Number(process.env.RANDOM_ORDER_SEEDS ?? 40);

  it('never shows older data and ends as the server has it', async () => {
    let endedByEvents = 0;
    for (let seed = 0; seed < seeds; seed += 1) {
      const { hasReadWhole } = await runInRandomOrder(seed);
      if (!hasReadWhole) endedByEvents += 1;
    }
    // Enough of them reach the end by the events alone.
    expect(endedByEvents).toBeGreaterThan(seeds / 5);
  }, 600_000);
});
