import { randomUUID } from 'node:crypto';
import {
  BoardResponseSchema,
  type MoveTaskRequest,
  MoveTaskResponseSchema,
  TaskResponseSchema,
  TaskVersionConflictResponseSchema,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { select: { id: true, boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const column = (category: string) =>
    project.boardColumns.find((row) => row.category === category)!;
  return { workspace, project, column };
}

async function createUser(name: string, role?: 'MEMBER' | 'ADMIN', workspaceId?: string) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `move-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
  if (role && workspaceId) {
    await stand.prisma.workspaceMember.create({ data: { workspaceId, userId: user.id, role } });
  }
  return user;
}

async function createTask(slug: string, title: string) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, DEFAULT_AUTHOR_ID),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title }),
  });
  expect(response.status).toBe(201);
  return TaskResponseSchema.parse(await response.json());
}

async function getTask(slug: string, taskKey: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}`,
    { headers: { authorization: await authorization(app, userId) } },
  );
  expect(response.status).toBe(200);
  return TaskResponseSchema.parse(await response.json());
}

async function moveTask(
  slug: string,
  taskKey: string,
  body: Omit<MoveTaskRequest, 'version'> & { version?: number },
  userId = DEFAULT_AUTHOR_ID,
) {
  const app = stand.apps[0]!;
  const version = body.version ?? (await getTask(slug, taskKey, userId)).version;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}/move`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ...body, version }),
  });
}

async function readBoard(slug: string) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/board`, {
    headers: { authorization: await authorization(app, DEFAULT_AUTHOR_ID) },
  });
  expect(response.status).toBe(200);
  return BoardResponseSchema.parse(await response.json());
}

/** Task keys of each column, in board order, keyed by category. */
function keysByColumn(board: { columns: { category: string; tasks: { key: string }[] }[] }) {
  return Object.fromEntries(
    board.columns.map(({ category, tasks }) => [category, tasks.map(({ key }) => key)]),
  );
}

/** A deterministic RNG so a failing random-walk run can be reproduced from its seed. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('POST …/tasks/:taskKey/move (UL-295)', () => {
  it('puts a card between two neighbours, at the start and at the end of its column', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two', 'Three', 'Four']) await createTask(workspace.slug, title);
    const todo = column('TODO');
    const one = await getTask(workspace.slug, 'WEB-1');
    const two = await getTask(workspace.slug, 'WEB-2');

    // Between two neighbours: WEB-4 lands between WEB-1 and WEB-2.
    const between = await moveTask(workspace.slug, 'WEB-4', {
      toColumnId: todo.id,
      beforeId: one.id,
      afterId: two.id,
    });
    expect(between.status).toBe(200);
    expect(MoveTaskResponseSchema.parse(await between.json())).toMatchObject({
      key: 'WEB-4',
      version: 2,
      position: expect.any(String) as string,
    });

    // At the start: no before-neighbour. At the end: no after-neighbour — the named
    // before-neighbour is the column's last card, which is WEB-2 after the moves above.
    expect(
      (
        await moveTask(workspace.slug, 'WEB-3', {
          toColumnId: todo.id,
          beforeId: null,
          afterId: one.id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await moveTask(workspace.slug, 'WEB-1', {
          toColumnId: todo.id,
          beforeId: two.id,
          afterId: null,
        })
      ).status,
    ).toBe(200);

    const board = await readBoard(workspace.slug);
    expect(keysByColumn(board)).toEqual({
      TODO: ['WEB-3', 'WEB-4', 'WEB-2', 'WEB-1'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: [],
    });
    const positions = board.columns[0]!.tasks.map(({ position }) => position);
    expect(positions).toEqual([...positions].sort());
  });

  it('puts a card into an empty column and between neighbours of another column', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two', 'Three']) await createTask(workspace.slug, title);
    const done = column('DONE');

    // An empty column takes no neighbours at all.
    const toEmpty = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: done.id,
      beforeId: null,
      afterId: null,
    });
    expect(toEmpty.status).toBe(200);
    const moved = MoveTaskResponseSchema.parse(await toEmpty.json());
    expect(moved.column).toMatchObject({ id: done.id, category: 'DONE' });
    expect(moved.status).toBe('DONE');

    const second = await moveTask(workspace.slug, 'WEB-2', {
      toColumnId: done.id,
      beforeId: null,
      afterId: null,
    });
    // DONE is not empty any more: both nulls name a slot that does not exist there.
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });

    const board = await readBoard(workspace.slug);
    const web1 = board.columns.find(({ id }) => id === done.id)!.tasks[0]!;
    const inserted = await moveTask(workspace.slug, 'WEB-3', {
      toColumnId: done.id,
      beforeId: web1.id,
      afterId: null,
    });
    expect(inserted.status).toBe(200);

    expect(keysByColumn(await readBoard(workspace.slug))).toEqual({
      TODO: ['WEB-2'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: ['WEB-1', 'WEB-3'],
    });
  });

  it('writes one status event for a column change and none inside one column', async () => {
    const { workspace, column } = await fixture();
    await createTask(workspace.slug, 'First');
    await createTask(workspace.slug, 'Second');
    const todo = column('TODO');
    const review = column('REVIEW');
    const one = await getTask(workspace.slug, 'WEB-1');

    // Same column: a pure reorder, no status change.
    expect(
      (
        await moveTask(workspace.slug, 'WEB-2', {
          toColumnId: todo.id,
          beforeId: null,
          afterId: one.id,
        })
      ).status,
    ).toBe(200);
    expect(await stand.prisma.taskEvent.findMany()).toEqual([]);

    // Another column: one STATUS event with the two columns.
    expect(
      (
        await moveTask(workspace.slug, 'WEB-2', {
          toColumnId: review.id,
          beforeId: null,
          afterId: null,
        })
      ).status,
    ).toBe(200);
    const events = await stand.prisma.taskEvent.findMany();
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'STATUS',
        actorType: 'USER',
        actorId: DEFAULT_AUTHOR_ID,
        before: { columnId: todo.id, name: todo.name, category: 'TODO' },
        after: { columnId: review.id, name: review.name, category: 'REVIEW' },
      }),
    ]);
  });

  it('answers 409 with the current task for a stale version and changes nothing', async () => {
    const { workspace, column } = await fixture();
    await createTask(workspace.slug, 'One');
    await createTask(workspace.slug, 'Two');
    const done = column('DONE');

    const stale = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: done.id,
      beforeId: null,
      afterId: null,
      version: 7,
    });
    expect(stale.status).toBe(409);
    const conflict = TaskVersionConflictResponseSchema.parse(await stale.json());
    expect(conflict.task).toMatchObject({ key: 'WEB-1', version: 1 });

    expect(keysByColumn(await readBoard(workspace.slug))).toEqual({
      TODO: ['WEB-1', 'WEB-2'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: [],
    });
    expect(await stand.prisma.taskEvent.findMany()).toEqual([]);
  });

  it('lets exactly one of two parallel moves at the same version win', async () => {
    const { workspace, project, column } = await fixture();
    await createTask(workspace.slug, 'Raced card');
    const done = column('DONE');
    const review = column('REVIEW');

    // Two distinct project members: their membership rows differ, so the membership-fact
    // lock cannot serialize the race — only the task row lock and the version-guarded
    // update decide the winner.
    const firstUser = await createUser('First mover', 'MEMBER', workspace.id);
    const secondUser = await createUser('Second mover', 'MEMBER', workspace.id);
    for (const user of [firstUser, secondUser]) {
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: user.id, role: 'MEMBER' },
      });
    }

    const [first, second] = await Promise.all([
      moveTask(
        workspace.slug,
        'WEB-1',
        { toColumnId: done.id, beforeId: null, afterId: null, version: 1 },
        firstUser.id,
      ),
      moveTask(
        workspace.slug,
        'WEB-1',
        { toColumnId: review.id, beforeId: null, afterId: null, version: 1 },
        secondUser.id,
      ),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const stored = await stand.prisma.task.findFirstOrThrow();
    expect(stored.version).toBe(2);
    expect(stored.columnId).toBeOneOf([done.id, review.id]);

    const events = await stand.prisma.taskEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('STATUS');
    expect(events[0]?.after).toMatchObject({ columnId: stored.columnId });

    const loser = first.status === 409 ? first : second;
    const conflict = TaskVersionConflictResponseSchema.parse(await loser.json());
    expect(conflict.task.version).toBe(2);
  });

  it('refuses a neighbour that is not a task of the target column', async () => {
    const { workspace, column } = await fixture();
    await createTask(workspace.slug, 'One');
    await createTask(workspace.slug, 'Two');
    const done = column('DONE');
    const two = await getTask(workspace.slug, 'WEB-2');

    for (const side of ['beforeId', 'afterId'] as const) {
      const response = await moveTask(workspace.slug, 'WEB-1', {
        toColumnId: done.id,
        beforeId: side === 'beforeId' ? two.id : null,
        afterId: side === 'afterId' ? two.id : null,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'task.move_neighbor_invalid' });
    }

    // A neighbour id that is not a task at all gets the same answer.
    const missing = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: done.id,
      beforeId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      afterId: null,
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: 'task.move_neighbor_invalid' });

    // The moving card cannot name itself as a neighbour.
    const one = await getTask(workspace.slug, 'WEB-1');
    const self = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: column('TODO').id,
      beforeId: one.id,
      afterId: two.id,
    });
    expect(self.status).toBe(400);
    expect(await self.json()).toMatchObject({ code: 'task.move_neighbor_invalid' });

    // The same id spelled in upper case is still the card itself, on either side.
    for (const side of ['beforeId', 'afterId'] as const) {
      const shouted = await moveTask(workspace.slug, 'WEB-1', {
        toColumnId: column('TODO').id,
        beforeId: side === 'beforeId' ? one.id.toUpperCase() : null,
        afterId: side === 'afterId' ? one.id.toUpperCase() : null,
      });
      expect(shouted.status).toBe(400);
      expect(await shouted.json()).toMatchObject({ code: 'task.move_neighbor_invalid' });
    }
    expect((await getTask(workspace.slug, 'WEB-1')).version).toBe(one.version);
  });

  it('lands in the slot when its key there equals its old key in another column', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two', 'Three']) await createTask(workspace.slug, title);
    const done = column('DONE');
    const inProgress = column('IN_PROGRESS');
    const id = async (taskKey: string) => (await getTask(workspace.slug, taskKey)).id;

    // Leave WEB-3 alone in DONE at `a1` while WEB-1 still sits at `a0` in TODO.
    const steps: [string, Omit<MoveTaskRequest, 'version'>][] = [
      ['WEB-2', { toColumnId: done.id, beforeId: null, afterId: null }],
      ['WEB-3', { toColumnId: done.id, beforeId: await id('WEB-2'), afterId: null }],
      ['WEB-2', { toColumnId: inProgress.id, beforeId: null, afterId: null }],
    ];
    for (const [taskKey, body] of steps) {
      expect((await moveTask(workspace.slug, taskKey, body)).status).toBe(200);
    }
    const one = await stand.prisma.task.findFirstOrThrow({ where: { number: 1 } });
    expect(one.position).toBe('a0');

    // In front of `a1` the slot's first key is `a0` again; the rollout trigger would send a
    // column change that keeps its key to the end, so the card must land in front all the same.
    const response = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: done.id,
      beforeId: null,
      afterId: await id('WEB-3'),
    });
    expect(response.status).toBe(200);
    const moved = MoveTaskResponseSchema.parse(await response.json());
    expect(moved.position).not.toBe('a0');
    expect(moved.position < 'a1').toBe(true);
    expect(keysByColumn(await readBoard(workspace.slug)).DONE).toEqual(['WEB-1', 'WEB-3']);
  });

  it('lets one of two different cards take a contested slot and refuses the other', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two']) await createTask(workspace.slug, title);
    for (const title of ['Three', 'Four']) await createTask(workspace.slug, title);
    const todo = column('TODO');
    const review = column('REVIEW');
    // WEB-3 and WEB-4 wait in REVIEW; both race for the slot between WEB-1 and WEB-2 in TODO.
    for (const taskKey of ['WEB-3', 'WEB-4']) {
      const response = await moveTask(workspace.slug, taskKey, {
        toColumnId: review.id,
        beforeId: null,
        afterId: taskKey === 'WEB-4' ? (await getTask(workspace.slug, 'WEB-3')).id : null,
      });
      expect(response.status).toBe(200);
    }
    const one = await getTask(workspace.slug, 'WEB-1');
    const two = await getTask(workspace.slug, 'WEB-2');
    const slot = { toColumnId: todo.id, beforeId: one.id, afterId: two.id };

    // The target column row lock serializes the two: the second re-reads the column, sees the
    // first card already between the neighbours and gets told its slot is gone.
    const [three, four] = await Promise.all([
      moveTask(workspace.slug, 'WEB-3', { ...slot, version: 2 }),
      moveTask(workspace.slug, 'WEB-4', { ...slot, version: 2 }),
    ]);
    expect([three.status, four.status].sort()).toEqual([200, 400]);
    const loser = three.status === 400 ? three : four;
    expect(await loser.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });

    const board = keysByColumn(await readBoard(workspace.slug));
    const winner = three.status === 200 ? 'WEB-3' : 'WEB-4';
    expect(board.TODO).toEqual(['WEB-1', winner, 'WEB-2']);
    expect(board.REVIEW).toEqual([winner === 'WEB-3' ? 'WEB-4' : 'WEB-3']);
  });

  it('refuses neighbours that do not stand next to each other', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two', 'Three', 'Four']) await createTask(workspace.slug, title);
    const todo = column('TODO');
    const one = await getTask(workspace.slug, 'WEB-1');
    const three = await getTask(workspace.slug, 'WEB-3');

    // WEB-2 stands between the named neighbours: there is no such slot.
    const gap = await moveTask(workspace.slug, 'WEB-4', {
      toColumnId: todo.id,
      beforeId: one.id,
      afterId: three.id,
    });
    expect(gap.status).toBe(400);
    expect(await gap.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });

    // The named slot backwards is not a slot either.
    const reversed = await moveTask(workspace.slug, 'WEB-4', {
      toColumnId: todo.id,
      beforeId: three.id,
      afterId: one.id,
    });
    expect(reversed.status).toBe(400);
    expect(await reversed.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });

    // `before` that is not the last card does not name the end of the column.
    const notLast = await moveTask(workspace.slug, 'WEB-4', {
      toColumnId: todo.id,
      beforeId: one.id,
      afterId: null,
    });
    expect(notLast.status).toBe(400);
    expect(await notLast.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });

    // `after` that is not the first card does not name the start.
    const notFirst = await moveTask(workspace.slug, 'WEB-4', {
      toColumnId: todo.id,
      beforeId: null,
      afterId: three.id,
    });
    expect(notFirst.status).toBe(400);
    expect(await notFirst.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });
  });

  it('refuses a target column of another project', async () => {
    const { workspace } = await fixture();
    const other = await fixture();
    await createTask(workspace.slug, 'Guarded card');
    const foreign = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: other.project.id, category: 'DONE' },
    });

    const response = await moveTask(workspace.slug, 'WEB-1', {
      toColumnId: foreign.id,
      beforeId: null,
      afterId: null,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'task.column_not_in_project' });
  });

  it('hides the move from a workspace member outside the project and forbids an observer', async () => {
    const { workspace, column } = await fixture();
    await createTask(workspace.slug, 'Hidden card');
    const done = column('DONE');
    const body = { toColumnId: done.id, beforeId: null, afterId: null };

    const outsider = await createUser('Move outsider', 'MEMBER', workspace.id);
    const hidden = await moveTask(workspace.slug, 'WEB-1', { ...body, version: 1 }, outsider.id);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'project.not_found' });

    // A workspace admin sees the project but without a membership may not write it.
    const admin = await createUser('Move admin', 'ADMIN', workspace.id);
    const forbidden = await moveTask(workspace.slug, 'WEB-1', { ...body, version: 1 }, admin.id);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'task.write_forbidden' });

    expect(keysByColumn(await readBoard(workspace.slug))).toEqual({
      TODO: ['WEB-1'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: [],
    });
  });

  it('keeps every card and gives each a distinct place after 100 random moves', async () => {
    const { workspace } = await fixture();
    const created = [] as { id: string; key: string }[];
    for (let index = 1; index <= 12; index += 1) {
      created.push(await createTask(workspace.slug, `Card ${String(index)}`));
    }
    const rng = mulberry32(0x295);

    for (let step = 0; step < 100; step += 1) {
      const board = await readBoard(workspace.slug);
      const all = board.columns.flatMap(({ tasks }) => tasks);
      const moving = all[Math.floor(rng() * all.length)]!;
      const target = board.columns[Math.floor(rng() * board.columns.length)]!;
      // The card leaves its column for the neighbour naming, as a dragged card does.
      const others = target.tasks.filter(({ id }) => id !== moving.id);
      const slot = Math.floor(rng() * (others.length + 1));
      const before = others[slot - 1];
      const after = others[slot];

      const response = await moveTask(workspace.slug, moving.key, {
        toColumnId: target.id,
        beforeId: before?.id ?? null,
        afterId: after?.id ?? null,
      });
      const move = `move ${String(step)} of ${moving.key}`;
      expect(response.status, move).toBe(200);
      // Nobody else moves here, so the neighbours still stand where the board showed them.
      const { position } = MoveTaskResponseSchema.parse(await response.json());
      if (before) expect(position > before.position, `${move}: after its neighbour`).toBe(true);
      if (after) expect(position < after.position, `${move}: before its neighbour`).toBe(true);
    }

    const board = await readBoard(workspace.slug);
    const all = board.columns.flatMap(({ tasks }) => tasks);
    expect(all).toHaveLength(created.length);
    expect(new Set(all.map(({ id }) => id))).toEqual(new Set(created.map(({ id }) => id)));
    for (const { tasks } of board.columns) {
      // Keys order a column, not the board: distinct per column, strictly ascending.
      const positions = tasks.map(({ position }) => position);
      expect(new Set(positions).size).toBe(tasks.length);
      expect(positions).toEqual([...positions].sort());
    }
  });
});
