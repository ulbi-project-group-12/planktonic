// UL-301: two people move cards on one board at the same time, each through another app instance,
// and no card is lost. 50 random moves per run, one run per seed. Run with `pnpm test:integration`.
//
// What a seed fixes: the fixture, and which card, which column and which random number for the slot
// each client draws at each step (one generator per client, so neither depends on the other's pace).
// What it cannot fix: the race. Who wins a contested slot, and which cards stand in a column when a
// client picks its slot there, depends on timing. So a rerun of a seed repeats the walk, not the
// interleaving, and every assertion below holds for any interleaving.
//
// A failure names its seed. To run that one alone (needs the services, apps/api/README.md):
//   BOARD_MOVES_SEED=<seed> pnpm --filter @app/api exec vitest run \
//     --config vitest.integration.config.ts board-concurrent-moves
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type BoardResponse,
  BoardResponseSchema,
  MoveTaskResponseSchema,
  type MoveTaskRequest,
  TASK_MOVED_EVENT,
  TaskMovedEvent,
  TaskResponseSchema,
  TaskVersionConflictResponseSchema,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { type EventRecorder, recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });

/** Ten runs in a row: each seed is a run of its own on a fresh workspace. */
const ALL_SEEDS = [301, 302, 303, 304, 305, 306, 307, 308, 309, 310];
const CARDS = 12;
const MOVES_PER_CLIENT = 25;
/** Over all seeds together, see the last test. */
const MIN_REFUSALS = 10;
const RUN_TIMEOUT_MS = 30_000;

function chosenSeeds(): number[] {
  const chosen = process.env.BOARD_MOVES_SEED;
  if (chosen === undefined || chosen === '') return ALL_SEEDS;
  const seed = Number(chosen);
  if (!Number.isInteger(seed)) throw new Error(`BOARD_MOVES_SEED is not an integer: ${chosen}`);
  return [seed];
}
const seeds = chosenSeeds();

/** A deterministic random number generator (the one of task-move.int-spec.ts). */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where a move has put a card: what an answer and a `task:moved` event both say. */
type Place = Pick<TaskMovedEvent, 'taskId' | 'columnId' | 'position' | 'version'>;

interface Card {
  id: string;
  position: string;
  /** The version a move sends. */
  version: number;
  /** Set when an event skipped a version: the card has moved on, `version` has not. */
  placedVersion?: number;
}

const latestVersion = ({ version, placedVersion }: Card): number => placedVersion ?? version;

/**
 * The board one client shows. The rules are those of the web client, `applyBoardEvent`,
 * `needsRead` and `keepNewerMoves` in apps/web/src/entities/task/model/apply-board-event.ts,
 * written again because this package cannot import web code: keep the two the same.
 */
class ClientBoard {
  private columns: { id: string; tasks: Card[] }[] = [];

  get columnIds(): string[] {
    return this.columns.map(({ id }) => id);
  }

  tasksOf(columnId: string): readonly Card[] {
    return this.columns.find(({ id }) => id === columnId)?.tasks ?? [];
  }

  find(taskId: string): Card | undefined {
    return this.columns.flatMap(({ tasks }) => tasks).find(({ id }) => id === taskId);
  }

  /** `applyBoardEvent`: false when the board does not hold the card or the column. */
  apply({ taskId, columnId, position, version }: Place): boolean {
    const card = this.find(taskId);
    if (!card) return false;
    // Late, repeated, or the echo of a move whose answer came first.
    if (version <= latestVersion(card)) return true;
    if (!this.columnIds.includes(columnId)) return false;
    this.put(
      version === card.version + 1
        ? { id: taskId, position, version }
        : { id: taskId, position, version: card.version, placedVersion: version },
      columnId,
    );
    return true;
  }

  /** `needsRead`, for the whole board: an event has skipped a version of some card. */
  get needsRead(): boolean {
    return this.columns.some(({ tasks }) =>
      tasks.some(({ placedVersion }) => placedVersion !== undefined),
    );
  }

  /** `keepNewerMoves`: a read may predate a move whose event has already arrived. */
  read(board: BoardResponse): void {
    const shown = this.columns;
    this.columns = board.columns.map(({ id, tasks }) => ({
      id,
      tasks: tasks.map((task) => ({
        id: task.id,
        position: task.position,
        version: task.version,
      })),
    }));
    for (const { id: columnId, tasks } of shown) {
      for (const card of tasks) {
        const read = this.find(card.id);
        if (!read || latestVersion(card) <= read.version) continue;
        if (card.placedVersion === undefined) this.put(card, columnId);
        else {
          this.apply({
            taskId: card.id,
            columnId,
            position: card.position,
            version: card.placedVersion,
          });
        }
      }
    }
  }

  private put(card: Card, columnId: string): void {
    for (const column of this.columns) {
      column.tasks = column.tasks.filter(({ id }) => id !== card.id);
      if (column.id !== columnId) continue;
      // Keys compare byte-wise, and so do ASCII strings here. Never `localeCompare`.
      const next = column.tasks.findIndex(({ position }) => position > card.position);
      column.tasks.splice(next === -1 ? column.tasks.length : next, 0, card);
    }
  }

  /** The version at which each card stands where this client shows it. */
  versions(): Map<string, number> {
    return new Map(
      this.columns.flatMap(({ tasks }) => tasks).map((card) => [card.id, latestVersion(card)]),
    );
  }

  /** Column by column, the cards in the order this client shows them. */
  snapshot(): BoardSnapshot {
    return this.columns.map(({ id, tasks }) => ({
      columnId: id,
      cards: tasks.map((card) => ({
        id: card.id,
        position: card.position,
        version: latestVersion(card),
      })),
    }));
  }
}

type BoardSnapshot = {
  columnId: string;
  cards: { id: string; position: string; version: number }[];
}[];

/** A workspace with project WEB, its four base columns, two project members and the cards. */
async function fixture() {
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const second = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Second mover',
      email: `${slug}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  const members = [
    { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const },
    { userId: second.id, role: 'MEMBER' as const },
  ];
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: members },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: members },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });

  const app = stand.apps[0]!;
  const projectUrl = `/api/workspaces/${slug}/projects/WEB`;
  const headers = {
    authorization: await authorization(app),
    'content-type': 'application/json',
  };
  const cards: { id: string; key: string }[] = [];
  for (let index = 1; index <= CARDS; index += 1) {
    const created = await fetch(`${await app.getUrl()}${projectUrl}/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: `Card ${String(index)}` }),
    });
    expect(created.status).toBe(201);
    const { id, key } = TaskResponseSchema.parse(await created.json());
    cards.push({ id, key });
  }
  return { projectId: workspace.projects[0]!.id, projectUrl, secondId: second.id, cards };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

interface Mover {
  label: string;
  board: ClientBoard;
  events: EventRecorder<TaskMovedEvent>;
  /** Events the board could not place. No card or column comes or goes here, so there are none. */
  unplaced: TaskMovedEvent[];
  /** Every move the server accepted, as its answer described it. */
  accepted: Place[];
  /** Refused for a stale version (409) and for a slot that is no longer there (400). */
  refused: { conflict: number; slot: number };
  readBoard(): Promise<BoardResponse>;
  sendMove(taskKey: string, body: MoveTaskRequest): Promise<Response>;
}

/** A signed-in client on `app`: a socket that feeds its own board, and its own REST calls. */
async function openMover(
  app: INestApplication,
  label: string,
  userId: string,
  { projectUrl }: Fixture,
): Promise<Mover> {
  const url = `${await app.getUrl()}${projectUrl}`;
  const headers = {
    authorization: await authorization(app, userId),
    'content-type': 'application/json',
  };
  const socket = await stand.connect(app, label, { as: userId });
  const board = new ClientBoard();
  const unplaced: TaskMovedEvent[] = [];
  socket.on(TASK_MOVED_EVENT, (event: TaskMovedEvent) => {
    if (!board.apply(event)) unplaced.push(event);
  });
  const mover: Mover = {
    label,
    board,
    unplaced,
    // Checks the payload against the contract; the listener above only applies it.
    events: recordEvents(socket, TASK_MOVED_EVENT, (payload) => TaskMovedEvent.parse(payload)),
    accepted: [],
    refused: { conflict: 0, slot: 0 },
    async readBoard() {
      const response = await fetch(`${url}/board`, { headers });
      expect(response.status, `${label} reads the board`).toBe(200);
      return BoardResponseSchema.parse(await response.json());
    },
    sendMove: (taskKey, body) =>
      fetch(`${url}/tasks/${taskKey}/move`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
  };
  board.read(await mover.readBoard());
  return mover;
}

const SLOT_GONE = ['task.move_neighbor_invalid', 'task.move_neighbors_not_adjacent'];

/**
 * One client's random walk. It decides on what its own board shows at that moment, as a person
 * does. A refused move is a step too: the client reads the board once and goes on.
 */
async function walk(mover: Mover, seed: number, cards: Fixture['cards']): Promise<void> {
  const { board, label } = mover;
  const random = mulberry32(seed);
  const below = (count: number) => Math.floor(random() * count);

  for (let step = 1; step <= MOVES_PER_CLIENT; step += 1) {
    // As the web client does. Without it the next move of that card gets a 409 with no race.
    if (board.needsRead) board.read(await mover.readBoard());

    // Always three draws, the first two over lists that never change: see the header.
    const moving = cards[below(cards.length)]!;
    const toColumnId = board.columnIds[below(board.columnIds.length)]!;
    const others = board.tasksOf(toColumnId).filter(({ id }) => id !== moving.id);
    const slot = below(others.length + 1);
    const where = `client ${label}, step ${String(step)}, ${moving.key}`;
    const shown = board.find(moving.id);
    if (!shown) throw new Error(`${where}: the card is not on this client's board`);

    // Taken now: what the client learns while the request is on its way still explains a refusal.
    const known = board.versions();
    const response = await mover.sendMove(moving.key, {
      toColumnId,
      beforeId: others[slot - 1]?.id ?? null,
      afterId: others[slot]?.id ?? null,
      version: shown.version,
    });
    const body: unknown = await response.json();

    if (response.status === 200) {
      const { id, column, position, version } = MoveTaskResponseSchema.parse(body);
      const place = { taskId: id, columnId: column.id, position, version };
      // The very next version: a move decided on an older picture of the card is never accepted.
      expect(place, where).toMatchObject({
        taskId: moving.id,
        columnId: toColumnId,
        version: shown.version + 1,
      });
      mover.accepted.push(place);
      board.apply(place);
      continue;
    }
    if (response.status === 409) {
      const { task } = TaskVersionConflictResponseSchema.parse(body);
      expect(task.version, `${where}: a 409 for a version that is current`).toBeGreaterThan(
        shown.version,
      );
      mover.refused.conflict += 1;
      board.read(await mover.readBoard());
      continue;
    }
    expect(
      { status: response.status, body },
      `${where}: neither moved nor refused for a board that is behind`,
    ).toMatchObject({ status: 400, body: { code: expect.toBeOneOf(SLOT_GONE) as string } });
    mover.refused.slot += 1;
    const current = await mover.readBoard();
    // On the board as it was sent the slot existed, so only a move of another card can have taken
    // it. The moving card itself does not count: were it the stale one, the answer would be a 409.
    const newer = current.columns
      .flatMap(({ tasks }) => tasks)
      .filter(({ id, version }) => id !== moving.id && version > (known.get(id) ?? 0));
    expect(newer.length, `${where}: a 400 though no other card has moved`).toBeGreaterThan(0);
    board.read(current);
  }
}

const byCardAndVersion = (
  a: Pick<Place, 'taskId' | 'version'>,
  b: Pick<Place, 'taskId' | 'version'>,
): number => (a.taskId === b.taskId ? a.version - b.version : a.taskId < b.taskId ? -1 : 1);

const placesOf = (events: readonly Place[]): Place[] =>
  events
    .map(({ taskId, columnId, position, version }) => ({ taskId, columnId, position, version }))
    .sort(byCardAndVersion);

/** Waits for the event of every accepted move; says which are missing if they do not all come. */
async function waitForEvents(mover: Mover, moves: readonly Place[]): Promise<void> {
  try {
    await mover.events.waitForCount(moves.length);
  } catch (cause) {
    const got = new Set(
      mover.events.events.map(({ taskId, version }) => `${taskId} v${String(version)}`),
    );
    const missing = moves
      .map(({ taskId, version }) => `${taskId} v${String(version)}`)
      .filter((name) => !got.has(name));
    throw new Error(
      `client ${mover.label}: task:moved lost or late for ${missing.join(', ') || 'no move'}`,
      { cause },
    );
  }
}

/** The board as the database holds it: the rows themselves, in `position` order (`COLLATE "C"`). */
async function databaseBoard(projectId: string): Promise<BoardSnapshot> {
  const columns = await stand.prisma.boardColumn.findMany({
    where: { projectId },
    orderBy: { position: 'asc' },
    select: { id: true },
  });
  const rows = await stand.prisma.task.findMany({
    where: { projectId },
    orderBy: { position: 'asc' },
    select: { id: true, columnId: true, position: true, version: true },
  });
  return columns.map((column) => ({
    columnId: column.id,
    cards: rows
      .filter(({ columnId }) => columnId === column.id)
      .map(({ id, position, version }) => ({ id, position, version })),
  }));
}

/** Both clients walk at the same time; then both boards must equal the database. */
async function run(seed: number): Promise<Mover[]> {
  const context = await fixture();
  const [one, two] = stand.apps;
  const a = await openMover(one!, 'A', DEFAULT_AUTHOR_ID, context);
  const b = await openMover(two!, 'B', context.secondId, context);
  const movers = [a, b];

  // Settled, not all: after a failure the other walk must not go on into the next test.
  const walks = await Promise.allSettled([
    walk(a, seed, context.cards),
    walk(b, seed ^ 0x9e3779b9, context.cards),
  ]);
  for (const result of walks) if (result.status === 'rejected') throw result.reason;

  const accepted = placesOf([...a.accepted, ...b.accepted]);
  for (const mover of movers) await waitForEvents(mover, accepted);

  const truth = await databaseBoard(context.projectId);
  const rows = truth.flatMap(({ columnId, cards }) => cards.map((card) => ({ ...card, columnId })));
  // No card is lost or doubled, and each has a place of its own in its column.
  expect(rows.map(({ id }) => id).sort(), 'the cards in the database').toEqual(
    context.cards.map(({ id }) => id).sort(),
  );
  for (const { cards } of truth) {
    const positions = cards.map(({ position }) => position);
    expect([...new Set(positions)].sort(), 'the keys of one column').toEqual(positions);
  }
  // Every accepted move counted once and no refused one did: versions 2 to the last of each card,
  // the last where the card stands now.
  expect(
    accepted.map(({ taskId, version }) => ({ taskId, version })),
    'the accepted moves against the versions in the database',
  ).toEqual(
    rows
      .flatMap(({ id, version }) =>
        Array.from({ length: version - 1 }, (_, index) => ({ taskId: id, version: index + 2 })),
      )
      .sort(byCardAndVersion),
  );
  for (const { id, columnId, position, version } of rows) {
    if (version === 1) continue;
    expect(accepted, 'the last accepted move of a card is where it stands').toContainEqual({
      taskId: id,
      columnId,
      position,
      version,
    });
  }

  for (const { label, board, events, unplaced, readBoard } of movers) {
    expect(placesOf(events.events), `client ${label}: one event per accepted move`).toEqual(
      accepted,
    );
    expect(unplaced, `client ${label}: events of an unknown card or column`).toEqual([]);
    // The board it holds, before any new read: columns, order, keys and versions.
    expect(board.snapshot(), `client ${label}: its board against the database`).toEqual(truth);
    const fresh = new ClientBoard();
    fresh.read(await readBoard());
    expect(fresh.snapshot(), `client ${label}: GET board against the database`).toEqual(truth);
  }
  for (const { label, accepted: own } of movers) {
    expect(own.length, `client ${label}: accepted moves`).toBeGreaterThan(0);
  }
  return movers;
}

describe('two clients on two instances move cards at the same time (UL-301)', () => {
  const refusals = new Map<number, number>();

  it.each(seeds)(
    'leaves both boards equal to the database after 50 random moves, seed %i',
    async (seed) => {
      let movers: Mover[];
      try {
        movers = await run(seed);
      } catch (error) {
        // The seed goes into the message itself; the diff of a failed assertion stays on the error.
        if (error instanceof Error) error.message = `[seed ${String(seed)}] ${error.message}`;
        throw error;
      }
      refusals.set(
        seed,
        movers.reduce((sum, { refused }) => sum + refused.conflict + refused.slot, 0),
      );
      const counts = movers.map(
        ({ label, accepted, refused }) =>
          `${label} ${String(accepted.length)} moved, ` +
          `${String(refused.conflict)} x 409, ${String(refused.slot)} x 400`,
      );
      console.log(`concurrent moves, seed ${String(seed)}: ${counts.join('; ')}`);
    },
    RUN_TIMEOUT_MS,
  );

  // With hardly a refusal the two walks never met, and the runs above prove nothing about a race.
  // One late event can refuse a move without one, hence the margin; a CI run has about a hundred.
  // One seed alone may be lucky, and a seed that failed has said so itself: then nothing to add.
  it.skipIf(seeds.length < ALL_SEEDS.length)('really races: many moves were refused', (context) => {
    context.skip(refusals.size < seeds.length, 'a seed did not finish');
    expect(
      [...refusals.values()].reduce((sum, count) => sum + count, 0),
      'refused moves over all seeds',
    ).toBeGreaterThan(MIN_REFUSALS);
  });
});
