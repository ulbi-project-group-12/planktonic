import { randomUUID } from 'node:crypto';
import { BoardResponseSchema, TaskResponseSchema } from '@app/contracts';
import { generateKeyBetween } from 'fractional-indexing';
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
      email: `board-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
  if (role && workspaceId) {
    await stand.prisma.workspaceMember.create({ data: { workspaceId, userId: user.id, role } });
  }
  return user;
}

async function getBoard(slug: string, userId: string | null = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/board`, {
    headers: userId === null ? {} : { authorization: await authorization(app, userId) },
  });
}

async function readBoard(slug: string) {
  const response = await getBoard(slug);
  expect(response.status).toBe(200);
  return BoardResponseSchema.parse(await response.json());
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

async function moveTask(slug: string, taskKey: string, columnId: string) {
  const app = stand.apps[0]!;
  const base = `${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}`;
  const headers = { authorization: await authorization(app, DEFAULT_AUTHOR_ID) };
  const current = TaskResponseSchema.parse(await (await fetch(base, { headers })).json());
  return fetch(base, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ version: current.version, columnId }),
  });
}

/** Task keys of each column, in board order, keyed by category. */
function keysByColumn(board: { columns: { category: string; tasks: { key: string }[] }[] }) {
  return Object.fromEntries(
    board.columns.map(({ category, tasks }) => [category, tasks.map(({ key }) => key)]),
  );
}

describe('GET …/projects/:key/board (UL-293)', () => {
  it('answers the four base columns in board order, each with its tasks', async () => {
    const { workspace } = await fixture();
    const first = await createTask(workspace.slug, 'First');
    await createTask(workspace.slug, 'Second');

    const board = await readBoard(workspace.slug);
    expect(
      board.columns.map(({ name, category, position }) => ({ name, category, position })),
    ).toEqual(
      BASE_BOARD_COLUMNS.map(({ name, category, position }) => ({ name, category, position })),
    );
    expect(keysByColumn(board)).toEqual({
      TODO: ['WEB-1', 'WEB-2'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: [],
    });
    expect(board.columns[0]?.tasks[0]).toEqual({
      id: first.id,
      key: 'WEB-1',
      number: 1,
      title: 'First',
      position: expect.any(String) as string,
      priority: 'MEDIUM',
      assignee: null,
      dueAt: null,
      blockedReason: null,
      version: first.version,
    });
  });

  it('carries the version a move needs, and it grows after the move (UL-296)', async () => {
    const { workspace, column } = await fixture();
    const task = await createTask(workspace.slug, 'Mover');
    const card = (await readBoard(workspace.slug)).columns[0]?.tasks[0];
    expect(card?.version).toBe(task.version);

    const app = stand.apps[0]!;
    const response = await fetch(
      `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/WEB/tasks/${task.key}/move`,
      {
        method: 'POST',
        headers: {
          authorization: await authorization(app, DEFAULT_AUTHOR_ID),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          toColumnId: column('DONE').id,
          beforeId: null,
          afterId: null,
          version: card?.version,
        }),
      },
    );
    expect(response.status).toBe(200);

    const done = (await readBoard(workspace.slug)).columns.find((row) => row.category === 'DONE');
    expect(done?.tasks).toEqual([
      expect.objectContaining({ key: task.key, version: task.version + 1 }),
    ]);
  });

  it('orders keys byte-wise, not by the database collation', async () => {
    const { workspace, project, column } = await fixture();
    const todo = column('TODO');
    // Under a linguistic collation "a0" < "a1" < "Zz"; byte-wise "Z" (0x5A) sorts before "a".
    for (const [number, position] of [
      [1, 'a0'],
      [2, 'Zz'],
      [3, 'a1'],
    ] as const) {
      await stand.prisma.task.create({
        data: {
          projectId: project.id,
          number,
          title: `Task ${position}`,
          authorId: DEFAULT_AUTHOR_ID,
          columnId: todo.id,
          position,
        },
      });
    }

    const board = await readBoard(workspace.slug);
    expect(board.columns[0]?.tasks.map(({ position }) => position)).toEqual(['Zz', 'a0', 'a1']);
  });

  it('puts a new task and a task after a status change at the end of the column', async () => {
    const { workspace, column } = await fixture();
    for (const title of ['One', 'Two', 'Three']) await createTask(workspace.slug, title);

    expect((await moveTask(workspace.slug, 'WEB-1', column('DONE').id)).status).toBe(200);
    expect((await moveTask(workspace.slug, 'WEB-3', column('DONE').id)).status).toBe(200);
    // Back to TODO: the end of the column, not the place the task had before.
    expect((await moveTask(workspace.slug, 'WEB-1', column('TODO').id)).status).toBe(200);
    await createTask(workspace.slug, 'Four');

    expect(keysByColumn(await readBoard(workspace.slug))).toEqual({
      TODO: ['WEB-2', 'WEB-1', 'WEB-4'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: ['WEB-3'],
    });
  });

  it('gives every task of parallel moves and creates its own place at the end', async () => {
    const { workspace, column } = await fixture();
    for (let index = 1; index <= 8; index += 1)
      await createTask(workspace.slug, `Task ${String(index)}`);
    for (const number of [5, 6]) {
      expect(
        (await moveTask(workspace.slug, `WEB-${String(number)}`, column('REVIEW').id)).status,
      ).toBe(200);
    }

    const [moves, creates] = await Promise.all([
      Promise.all([
        ...[1, 2, 3, 4].map((number) =>
          moveTask(workspace.slug, `WEB-${String(number)}`, column('DONE').id),
        ),
        // Moves back into TODO race the creates, which append to TODO too.
        ...[5, 6].map((number) =>
          moveTask(workspace.slug, `WEB-${String(number)}`, column('TODO').id),
        ),
      ]),
      Promise.all([
        createTask(workspace.slug, 'Parallel A'),
        createTask(workspace.slug, 'Parallel B'),
      ]),
    ]);
    expect(moves.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(creates.map(({ key }) => key).sort()).toEqual(['WEB-10', 'WEB-9']);

    const board = keysByColumn(await readBoard(workspace.slug));
    expect([...(board.DONE ?? [])].sort()).toEqual(['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4']);
    expect(board.TODO?.slice(0, 2)).toEqual(['WEB-7', 'WEB-8']);
    expect([...(board.TODO?.slice(2) ?? [])].sort()).toEqual(['WEB-10', 'WEB-5', 'WEB-6', 'WEB-9']);
    expect(board.REVIEW).toEqual([]);
  });

  it('answers 403 to a workspace admin outside the project and 404 to a workspace member', async () => {
    const { workspace } = await fixture();
    // A workspace admin sees the project, so the missing project membership is a visible 403,
    // the same answer the task list gives (UL-275).
    const admin = await createUser('Board admin', 'ADMIN', workspace.id);
    const forbidden = await getBoard(workspace.slug, admin.id);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'task.read_forbidden' });

    const member = await createUser('Board member', 'MEMBER', workspace.id);
    const hidden = await getBoard(workspace.slug, member.id);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'project.not_found' });
  });

  it('answers 404 to a user outside the workspace and 401 without authentication', async () => {
    const { workspace } = await fixture();
    const stranger = await createUser('Board stranger');
    expect((await getBoard(workspace.slug, stranger.id)).status).toBe(404);
    expect((await getBoard(workspace.slug, null)).status).toBe(401);
  });
});

describe('board positions written by a release without them (UL-293)', () => {
  it('puts a task inserted or moved without a key at the end of its column', async () => {
    const { workspace, project, column } = await fixture();
    await createTask(workspace.slug, 'Current release');
    // What the previous release writes: no position on insert, only column_id on a move.
    await stand.prisma.$executeRaw`
      WITH seq AS (
        UPDATE projects SET task_seq = task_seq + 1 WHERE id = ${project.id}::uuid
        RETURNING task_seq
      )
      INSERT INTO tasks (project_id, number, title, author_id, column_id)
      SELECT ${project.id}::uuid, seq.task_seq, 'Old insert', ${DEFAULT_AUTHOR_ID}::uuid,
        ${column('TODO').id}::uuid
      FROM seq
    `;
    await createTask(workspace.slug, 'Moved by the old release');
    for (const number of [1, 3]) {
      await stand.prisma.$executeRaw`
        UPDATE tasks SET column_id = ${column('DONE').id}::uuid, version = version + 1
        WHERE project_id = ${project.id}::uuid AND number = ${number}
      `;
    }
    await createTask(workspace.slug, 'After the old writes');

    const board = await readBoard(workspace.slug);
    expect(keysByColumn(board)).toEqual({
      TODO: ['WEB-2', 'WEB-4'],
      IN_PROGRESS: [],
      REVIEW: [],
      DONE: ['WEB-1', 'WEB-3'],
    });
    // Every key the guard wrote stays one the library accepts and appends after.
    for (const { tasks } of board.columns) {
      for (const { position } of tasks) {
        expect(() => generateKeyBetween(position, null)).not.toThrow();
      }
    }
  });

  it('serializes old inserts with current moves into an empty column', async () => {
    const { workspace, project, column } = await fixture();
    for (let index = 1; index <= 4; index += 1)
      await createTask(workspace.slug, `Task ${String(index)}`);
    for (let number = 1; number <= 4; number += 1) {
      expect(
        (await moveTask(workspace.slug, `WEB-${String(number)}`, column('DONE').id)).status,
      ).toBe(200);
    }

    // The previous release creates under the project row only, the current one moves under the
    // task row and the column: without the column lock in the guard both read an empty TODO.
    const oldInsert = (title: string) => stand.prisma.$executeRaw`
      WITH seq AS (
        UPDATE projects SET task_seq = task_seq + 1 WHERE id = ${project.id}::uuid
        RETURNING task_seq
      )
      INSERT INTO tasks (project_id, number, title, author_id, column_id)
      SELECT ${project.id}::uuid, seq.task_seq, ${title}, ${DEFAULT_AUTHOR_ID}::uuid,
        ${column('TODO').id}::uuid
      FROM seq
    `;
    const [inserts, moves] = await Promise.all([
      Promise.all(['Old A', 'Old B', 'Old C'].map(oldInsert)),
      Promise.all(
        [1, 2, 3, 4].map((number) =>
          moveTask(workspace.slug, `WEB-${String(number)}`, column('TODO').id),
        ),
      ),
    ]);
    expect(inserts).toEqual([1, 1, 1]);
    expect(moves.map(({ status }) => status)).toEqual([200, 200, 200, 200]);

    const board = await readBoard(workspace.slug);
    const todo = board.columns.find(({ category }) => category === 'TODO')?.tasks ?? [];
    expect(todo.map(({ key }) => key).sort()).toEqual(
      ['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4', 'WEB-5', 'WEB-6', 'WEB-7'].sort(),
    );
    expect(new Set(todo.map(({ position }) => position)).size).toBe(7);
  });

  it('gives base columns inserted without a key their order of insertion', async () => {
    const { workspace } = await fixture();
    const other = await stand.prisma.project.create({
      data: { workspaceId: workspace.id, key: 'OLD', name: 'Old release' },
    });
    await stand.prisma.$executeRaw`
      INSERT INTO board_columns (project_id, name, category) VALUES
        (${other.id}::uuid, 'To do', 'TODO'),
        (${other.id}::uuid, 'In progress', 'IN_PROGRESS'),
        (${other.id}::uuid, 'Review', 'REVIEW'),
        (${other.id}::uuid, 'Done', 'DONE')
    `;
    const columns = await stand.prisma.boardColumn.findMany({
      where: { projectId: other.id },
      orderBy: { position: 'asc' },
      select: { category: true },
    });
    expect(columns.map(({ category }) => category)).toEqual([
      'TODO',
      'IN_PROGRESS',
      'REVIEW',
      'DONE',
    ]);
  });
});
