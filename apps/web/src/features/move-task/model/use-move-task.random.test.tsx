import { onlineManager, type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardResponse, BoardTask, MoveTaskRequest } from '@app/contracts';
import { applyTaskMoved, taskKeys, useBoard } from '@/entities/task';
import { createQueryClient } from '@/shared/api';
import { toast } from '@/shared/ui/toast';
import type { DropPlace } from '../lib/move-target';
import { useMoveTask } from './use-move-task';
import messages from '../../../../messages/en/task.json';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

/**
 * Moves, answers, failures, conflicts, events, reads, drops made offline and the board left and
 * opened again, in random order (UL-298), against a plain model: a server that keeps lists of cards, and a list of the drops that have not been answered.
 */

const SLUG = 'alpha-team';
const KEY = 'WEB';
const COLUMNS = 3;
const CARDS = 5;
const STEPS = 45;
const uuid = (kind: string, n: number) => `0198e99f-5b4d-7b3f-b58f-${kind.repeat(11)}${String(n)}`;
const columnIds = Array.from({ length: COLUMNS }, (_, n) => uuid('c', n));
const cardIds = Array.from({ length: CARDS }, (_, n) => uuid('a', n));
const keyOf = (taskId: string) => `WEB-${String(cardIds.indexOf(taskId) + 1)}`;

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

type Placed = Record<string, string[]>;

const idsOf = ({ columns }: BoardResponse): Placed =>
  Object.fromEntries(columns.map(({ id, tasks }) => [id, tasks.map((task) => task.id)]));

/** The cards with one of them taken out and put in a place, written without the code under test. */
function put(cards: Placed, taskId: string, { columnId, nextTo }: DropPlace): Placed {
  const next = Object.fromEntries(
    Object.entries(cards).map(([id, ids]) => [id, ids.filter((other) => other !== taskId)]),
  );
  const target = next[columnId] ?? [];
  const beside = nextTo ? target.indexOf(nextTo.taskId) : -1;
  target.splice(
    beside === -1 ? target.length : beside + (nextTo?.edge === 'bottom' ? 1 : 0),
    0,
    taskId,
  );
  return next;
}

function createServer() {
  const cards = new Map(
    cardIds.map((id, n) => [
      id,
      { columnId: columnIds[n % COLUMNS] ?? '', rank: n + 1, version: 1 },
    ]),
  );
  const position = (rank: number) => `a${rank.toFixed(12).padStart(20, '0')}`;
  const inColumn = (columnId: string, without?: string) =>
    [...cards]
      .filter(([id, card]) => card.columnId === columnId && id !== without)
      .sort(([, a], [, b]) => a.rank - b.rank);
  const board = (): BoardResponse => ({
    columns: columnIds.map((columnId, n) => ({
      id: columnId,
      name: `Column ${String(n)}`,
      category: 'TODO',
      position: `a${String(n)}`,
      tasks: inColumn(columnId).map(([id, card]): BoardTask => ({
        id,
        key: keyOf(id),
        number: cardIds.indexOf(id) + 1,
        title: id,
        position: position(card.rank),
        priority: 'MEDIUM',
        assignee: null,
        dueAt: null,
        blockedReason: null,
        version: card.version,
      })),
    })),
  });
  /** The task alone: with its column, without its position. */
  const task = (taskId: string) => {
    const column = board().columns.find(({ tasks }) => tasks.some(({ id }) => id === taskId))!;
    return {
      ...column.tasks.find(({ id }) => id === taskId)!,
      position: undefined,
      column: { id: column.id, name: column.name, category: column.category },
      status: column.category,
    };
  };
  const event = (taskId: string) => {
    const card = cards.get(taskId)!;
    return {
      workspaceSlug: SLUG,
      projectKey: KEY,
      taskId,
      taskKey: keyOf(taskId),
      columnId: card.columnId,
      position: position(card.rank),
      version: card.version,
    };
  };
  const place = (taskId: string, columnId: string, wanted: number) => {
    const others = inColumn(columnId, taskId).map(([, { rank }]) => rank);
    // Past the end is the end: with a slot that is not there two cards would get one key.
    const slot = Math.min(wanted, others.length);
    const before = others[slot - 1] ?? 0;
    const card = cards.get(taskId)!;
    card.columnId = columnId;
    card.rank = (before + (others[slot] ?? before + 2)) / 2;
    card.version += 1;
  };
  /** The rules of the api: a version that is not current, neighbours that are not adjacent. */
  const move = (taskId: string, { toColumnId, beforeId, afterId, version }: MoveTaskRequest) => {
    if (cards.get(taskId)?.version !== version) return 'conflict';
    const others = inColumn(toColumnId, taskId).map(([id]) => id);
    const slot = beforeId === null ? 0 : others.indexOf(beforeId) + 1;
    if (beforeId !== null && slot === 0) return 'neighbors';
    if ((others[slot] ?? null) !== afterId) return 'neighbors';
    place(taskId, toColumnId, slot);
    return 'done';
  };
  return { cards, board, task, event, place, move };
}

interface Request {
  url: string;
  taskId?: string;
  body?: MoveTaskRequest;
  board?: BoardResponse;
  answer: (response: Response) => void;
  fail: () => void;
}

/**
 * Only what the client reads of an answer. The body of a real `Response` is a stream: how many turns
 * of the event loop it takes depends on the machine.
 */
const json = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers(),
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as Response;

/**
 * Lets every promise and every batched render run, and `ms` of the clock pass. The clock is a fake
 * one: on the real one a loaded machine got to a step before the board had drawn the last one.
 */
const settle = (ms = 5) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** A card of the cached board. */
type Told = BoardTask & { placedVersion?: number };

const placedOf = ({ version, placedVersion }: Told) => placedVersion ?? version;

interface ModelDrop {
  taskId: string;
  place: DropPlace;
  version: number;
  /** The board it was made on has been left: nobody there hears of its failure. */
  isLeft?: boolean;
}

async function run(seed: number) {
  const random = randomFrom(seed);
  const pick = <T,>(items: readonly T[]): T => items[random(items.length)]!;
  const server = createServer();
  const requests: Request[] = [];
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = input;
    return new Promise<Response>((resolve, reject) => {
      const request: Request = {
        url,
        answer: resolve,
        fail: () => {
          reject(new TypeError('Failed to fetch'));
        },
      };
      init?.signal?.addEventListener('abort', () => {
        const index = requests.indexOf(request);
        if (index !== -1) requests.splice(index, 1);
        reject(new DOMException('Aborted', 'AbortError'));
      });
      if (url.endsWith('/move')) {
        const key = /tasks\/([^/]+)\/move$/.exec(url)?.[1];
        request.taskId = cardIds.find((id) => keyOf(id) === key);
        request.body = JSON.parse(init?.body as string) as MoveTaskRequest;
      } else if (url.endsWith('/board')) {
        // What the read says is decided now or when it is answered: both happen.
        if (random(2) === 0) request.board = server.board();
      } else {
        // The one task of an event that has skipped a version (UL-909).
        const key = /tasks\/([^/]+)$/.exec(url)?.[1];
        const taskId = cardIds.find((id) => keyOf(id) === key);
        resolve(json(taskId ? server.task(taskId) : []));
        return;
      }
      requests.push(request);
    });
  });
  // The wait before the board is read whole after an event (UL-909), and the time between the steps.
  // Of its own numbers: the steps of a seed do not depend on how many waits it has.
  const randomTime = randomFrom(-1 - seed);
  vi.spyOn(Math, 'random').mockImplementation(() => randomTime(1_000) / 1_000);
  const queryClient: QueryClient = createQueryClient({ retry: false });
  const boardKey = taskKeys.board(SLUG, KEY);
  queryClient.setQueryData(boardKey, server.board());
  const wrapper = ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale="en" messages={{ task: messages }}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </NextIntlClientProvider>
  );
  const open = () =>
    renderHook(
      () => {
        const { data } = useBoard(SLUG, KEY);
        return useMoveTask(SLUG, KEY, data!);
      },
      { wrapper },
    );
  let view = open();
  const now = () => view.result.current;
  await settle();

  let waiting: ModelDrop[] = [];
  const events: object[] = [];
  const answers = new Map<string, { columnId: string; card: BoardTask }>();
  /** The cached board, with the answers it could not take: they came after a read had failed. */
  const told = (): BoardResponse => {
    const { columns } = queryClient.getQueryData<BoardResponse>(boardKey)!;
    const held = new Map(columns.flatMap(({ tasks }) => tasks as Told[]).map((c) => [c.id, c]));
    const newer = [...answers].filter(([id, { card }]) => card.version > placedOf(held.get(id)!));
    return {
      columns: columns.map((column) => {
        const tasks = column.tasks.filter(({ id }) => !newer.some(([other]) => other === id));
        for (const [, { columnId, card }] of newer) {
          if (columnId !== column.id) continue;
          // Below a card with the same key, see `checkKeys`.
          const next = tasks.findIndex(({ position }) => position > card.position);
          tasks.splice(next === -1 ? tasks.length : next, 0, card);
        }
        return { ...column, tasks };
      }),
    };
  };
  const cachedCard = (taskId: string) =>
    told()
      .columns.flatMap(({ tasks }) => tasks)
      .find(({ id }) => id === taskId)!;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  /**
   * Whether a card stands in the place its user has chosen. Not when the card it was dropped next to
   * has left: `put` then draws it at the end of the column, but nobody has chosen the end. The
   * server has no such place either: `beforeId` and `afterId` have to be in the column.
   */
  const standsIn = (cards: Placed, { taskId, place }: Pick<ModelDrop, 'taskId' | 'place'>) =>
    (!place.nextTo || (cards[place.columnId] ?? []).includes(place.nextTo.taskId)) &&
    same(put(cards, taskId, place), cards);
  const toldPlace = (taskId: string) => ({
    columnId: told().columns.find(({ tasks }) => tasks.some(({ id }) => id === taskId))!.id,
    position: cachedCard(taskId).position,
  });
  type ToldPlace = ReturnType<typeof toldPlace> & { version: number };
  /** Where each card stood when its user last chose a place for it, or was last told of one. */
  const seen = new Map<string, ToldPlace>();
  const own: (ToldPlace & { taskId: string })[] = [];
  /** The moves without an answer: maybe done. */
  const lost: ModelDrop[] = [];
  const see = (taskId: string) => {
    seen.set(taskId, { ...toldPlace(taskId), version: cachedCard(taskId).version });
  };
  /** Whether the card stands where its user knows it or has put it. */
  const isWhereLeft = (taskId: string) => {
    const place = toldPlace(taskId);
    const { version: known, ...before } = seen.get(taskId)!;
    const cards = idsOf(told());
    return (
      same(place, before) ||
      waiting.some((other) => other.taskId === taskId) ||
      own.some(
        ({ taskId: id, version, ...to }) => id === taskId && version > known && same(to, place),
      ) ||
      lost.some(
        (drop) =>
          drop.taskId === taskId &&
          drop.version + 1 === cachedCard(taskId).version &&
          standsIn(cards, drop),
      )
    );
  };
  const onBoard = (drops: ModelDrop[]) =>
    drops.reduce((cards, { taskId, place }) => put(cards, taskId, place), idsOf(told()));
  const failureOf = (taskId: string) => now().failures.find((failure) => failure.taskId === taskId);
  /** The messages about drops made on a board that was left since: the cards each has to name. */
  let toasts: string[][] = [];
  const moveRequest = () => requests.find(({ taskId }) => taskId !== undefined);
  const newest = new Map<string, number>();

  /**
   * The cache is in the order of the keys. Two cards of a column have one key only while the board
   * has not heard that one of them has moved: the api gives a key again once it is free
   * (`generateKeyBetween` of the same neighbours; the index is unique among the cards as they are).
   * Neither order of the two is known to be right then, and the board puts the newcomer below.
   */
  const checkKeys = (where: string) => {
    for (const { id: columnId, tasks } of queryClient.getQueryData<BoardResponse>(boardKey)!
      .columns) {
      for (const [index, card] of tasks.entries()) {
        const above = tasks[index - 1];
        if (!above) continue;
        expect(above.position <= card.position, where).toBe(true);
        if (above.position !== card.position) continue;
        const hasMoved = [above, card].some(({ id, position }) => {
          const { columnId: column, position: key } = server.event(id);
          return column !== columnId || key !== position;
        });
        expect(hasMoved, `${where}: two cards with one key`).toBe(true);
      }
    }
  };

  const check = (step: string) => {
    const where = `seed ${String(seed)}, ${step}`;
    checkKeys(where);
    // Each failure on a board that was left is told once, with every card that went back.
    const titles = vi.mocked(toast).mock.calls.map(([{ title }]) => title.match(/WEB-\d+/g));
    expect(titles, where).toEqual(toasts);
    vi.mocked(toast).mockClear();
    toasts = [];
    // The screen: what the server and its events have said, with the waiting drops on top.
    expect(idsOf(now().board), where).toEqual(onBoard(waiting));
    expect(now().pendingTaskKeys, where).toEqual(waiting.map(({ taskId }) => keyOf(taskId)));
    // One request at a time, for the oldest drop, with the version its user saw.
    const sent = requests.filter(({ taskId }) => taskId !== undefined);
    expect(sent.length, where).toBe(waiting.length === 0 ? 0 : 1);
    if (sent[0]) {
      expect(sent[0].taskId, where).toBe(waiting[0]?.taskId);
      expect(sent[0].body?.version, where).toBe(waiting[0]?.version);
      expect(sent[0].body?.toColumnId, where).toBe(waiting[0]?.place.columnId);
    }
    // Nothing late takes a card back to an older version.
    for (const id of cardIds) {
      const { version, placedVersion } = cachedCard(id) as BoardTask & { placedVersion?: number };
      const now = placedVersion ?? version;
      expect(now, where).toBeGreaterThanOrEqual(newest.get(id) ?? 0);
      newest.set(id, now);
    }
    // One message per card.
    const failed = now().failures.map(({ taskId }) => taskId);
    expect(new Set(failed).size, where).toBe(failed.length);
  };

  /** Drops the hook ends by itself, without a request: they stand there, or their place is gone. */
  const skipUnsent = () => {
    while (waiting.length > now().pendingTaskKeys.length) {
      const head = waiting.shift()!;
      // Without a request: the server would refuse a place next to a card that has left.
      if (!standsIn(idsOf(told()), head)) giveUp(head);
    }
  };
  /** The model of a failure: later drops of the card and those beside it go with it. */
  const giveUp = (failed: ModelDrop) => {
    const back = [failed.taskId];
    waiting = waiting.filter(({ taskId, place }) => {
      if (!back.includes(taskId) && !back.includes(place.nextTo?.taskId ?? '')) return true;
      back.push(taskId);
      return false;
    });
    if (failed.isLeft) toasts.push([...new Set(back)].map(keyOf));
  };

  const drop = async () => {
    const shown = idsOf(now().board);
    const taskId = pick(cardIds);
    const columnId = pick(columnIds);
    const beside = [undefined, ...(shown[columnId] ?? []).filter((id) => id !== taskId)];
    const nextTo = pick(beside);
    const place: DropPlace = nextTo
      ? { columnId, nextTo: { taskId: nextTo, edge: random(2) === 0 ? 'top' : 'bottom' } }
      : { columnId };
    const moves = !same(put(shown, taskId, place), shown);
    const { position, version } = cachedCard(taskId);
    const isOffline = random(5) === 0;
    if (moves) see(taskId);
    act(() => {
      onlineManager.setOnline(!isOffline);
      now().move({ taskId, taskKey: keyOf(taskId), position, version, leftColumn: false }, place);
      onlineManager.setOnline(true);
    });
    if (moves && isOffline) {
      expect(failureOf(taskId), `seed ${String(seed)}, offline`).toMatchObject({
        retryable: true,
        place,
      });
    } else if (moves) waiting.push({ taskId, place, version });
    await settle();
  };

  const answerMove = async (how: number) => {
    const request = moveRequest();
    const [head] = waiting;
    if (!request?.taskId || !request.body || !head) return;
    requests.splice(requests.indexOf(request), 1);
    const { taskId, body } = request;
    // 0 a server error, 1 no answer, 2 done but no answer, else the server decides.
    const outcome = how < 2 ? 'failed' : server.move(taskId, body);
    if (outcome === 'done') events.push(server.event(taskId));
    waiting.shift();
    const before = failureOf(taskId);
    if (outcome === 'done' && how > 2) {
      const card = cardOnServer(taskId);
      // At the end: the answers are laid over the board in their order.
      answers.delete(taskId);
      answers.set(taskId, { columnId: body.toColumnId, card });
      const place = { columnId: body.toColumnId, position: card.position, version: card.version };
      own.push({ taskId, ...place });
      for (const later of waiting) {
        if (later.taskId !== taskId) continue;
        later.version = card.version;
        seen.set(taskId, place);
      }
      request.answer(json({ ...card, column: { id: body.toColumnId } }));
    } else {
      giveUp(head);
      if (outcome === 'conflict') {
        request.answer(json({ code: 'task.version_conflict', message: 'x' }, 409));
      } else if (outcome === 'neighbors') {
        request.answer(json({ code: 'task.move_neighbors_not_adjacent', message: 'x' }, 400));
      } else if (how === 0) request.answer(json({ code: 'server.internal', message: 'x' }, 500));
      else {
        lost.push(head);
        request.fail();
      }
    }
    await settle();
    if (outcome === 'conflict' && !head.isLeft && !before) {
      const isMaybeOwn = lost.some(
        (drop) => drop.taskId === taskId && drop.version === head.version,
      );
      const where = `seed ${String(seed)}, ${outcome}`;
      expect(failureOf(taskId)?.changed, where).toBe(isMaybeOwn ? 'card' : 'others');
    }
  };
  const cardOnServer = (taskId: string) =>
    server
      .board()
      .columns.flatMap(({ tasks }) => tasks)
      .find(({ id }) => id === taskId)!;

  const answerRead = async () => {
    const request = requests.find(({ url }) => url.endsWith('/board'));
    if (!request) return;
    requests.splice(requests.indexOf(request), 1);
    if (random(6) === 0) request.fail();
    else request.answer(json(request.board ?? server.board()));
    await settle();
  };
  const hearEvent = async () => {
    // Sometimes lost, sometimes heard twice.
    const event = events.shift();
    if (!event) return;
    if (random(8) === 0) return;
    act(() => {
      applyTaskMoved(queryClient, event);
      if (random(4) === 0) applyTaskMoved(queryClient, event);
    });
    await settle();
  };
  const somebodyMoves = async () => {
    const taskId = pick(cardIds);
    server.place(taskId, pick(columnIds), random(3));
    events.push(server.event(taskId));
    await settle();
  };
  const retry = async () => {
    const { retry: again, failures } = now();
    if (!again) return;
    // What it has to send, from the messages on the screen: nothing here is taken from the hook.
    const refused: string[] = [];
    for (const { taskId, place, retryable } of failures) {
      if (!retryable) continue;
      const shown = onBoard(waiting);
      const stands = place.nextTo && shown[place.columnId]?.includes(place.nextTo.taskId);
      const goal = stands ? place : { columnId: place.columnId };
      if (same(put(shown, taskId, goal), shown)) continue;
      if (isWhereLeft(taskId)) {
        waiting.push({ taskId, place: goal, version: cachedCard(taskId).version });
        see(taskId);
      } else refused.push(taskId);
    }
    act(again);
    for (const taskId of refused) {
      expect(failureOf(taskId), `seed ${String(seed)}, retry`).toMatchObject({ retryable: false });
    }
    await settle();
  };
  const leaveAndReturn = async () => {
    view.unmount();
    view = open();
    for (const drop of waiting) drop.isLeft = true;
    await settle();
  };

  const steps = [drop, drop, drop, somebodyMoves, hearEvent, hearEvent, answerRead, retry, retry];
  for (let step = 0; step < STEPS; step += 1) {
    const kind = random(steps.length + 4);
    const action = random(25) === 0 ? leaveAndReturn : steps[kind];
    if (action) await action();
    else await answerMove(random(9));
    // Now and then long enough for a delayed read to start.
    if (randomTime(3) === 0) await settle(randomTime(1_000));
    skipUnsent();
    check(`step ${String(step)} ${action?.name ?? 'answerMove'}`);
  }

  // Everything still on its way arrives, and the board is read once more.
  while (waiting.length > 0) {
    await answerMove(9);
    skipUnsent();
    check('draining');
  }
  const read = act(() => queryClient.invalidateQueries({ queryKey: boardKey }));
  for (let round = 0; round < 6; round += 1) {
    const request = requests.find(({ url }) => url.endsWith('/board'));
    if (request) {
      requests.splice(requests.indexOf(request), 1);
      request.answer(json(server.board()));
    }
    await settle();
  }
  await read;
  expect(idsOf(now().board), `seed ${String(seed)}, at the end`).toEqual(idsOf(server.board()));
  view.unmount();
  queryClient.clear();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

describe('useMoveTask in random order', () => {
  // More of them: `RANDOM_ORDER_SEEDS=5000 pnpm --filter @app/web test use-move-task.random`.
  const seeds = Number(process.env.RANDOM_ORDER_SEEDS ?? 80);
  if (!Number.isSafeInteger(seeds) || seeds < 1) {
    // A mistyped number would leave the blocks empty, and they would pass.
    throw new Error('RANDOM_ORDER_SEEDS must be a positive whole number');
  }
  const blockSize = Math.ceil(seeds / 8);

  it.each(Array.from({ length: 8 }, (_, block) => block))(
    'agrees with the plain model, seeds of block %i',
    async (block) => {
      const first = block * blockSize;
      for (let seed = first; seed < first + blockSize; seed += 1) await run(seed);
    },
    600_000,
  );

  // UL-1094: in the first four the model was wrong about the server or the board, not the board.
  it.each([
    [715, 'tells of a drop that ended without a request on a board that was left'],
    [1218, 'does not take a place for its own when the card beside it has left'],
    [1861, 'gives up a drop next to a card that has left, at the end of the column too'],
    [2906, 'puts a moved card below one whose key it has got, until the other move is heard of'],
    [306, 'sends the next drop from the board with the answers it could not take'],
    [1248, 'writes an answered move into the board, as its event would'],
  ])('seed %i: %s', async (seed) => {
    await run(seed);
  });
});
