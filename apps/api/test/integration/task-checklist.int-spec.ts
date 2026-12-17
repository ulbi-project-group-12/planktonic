import { randomUUID } from 'node:crypto';
import {
  CHECKLIST_MAX_ITEMS,
  ChecklistItemSchema,
  TaskResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

/** A workspace with project WEB and its task WEB-1, both joined by the default author. */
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
          taskSeq: 1,
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const todo = project.boardColumns.find((column) => column.category === 'TODO')!;
  const task = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Checklist task',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: todo.id,
      position: 'a0',
    },
  });
  return { workspace, project, task };
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const checklistPath = (slug: string, taskKey = 'WEB-1') =>
  `/workspaces/${slug}/projects/WEB/tasks/${taskKey}/checklist`;

async function addItem(slug: string, text: string, userId = DEFAULT_AUTHOR_ID) {
  return call('POST', checklistPath(slug), { text }, userId);
}

async function getTask(slug: string) {
  const response = await call('GET', `/workspaces/${slug}/projects/WEB/tasks/WEB-1`);
  expect(response.status).toBe(200);
  return TaskResponseSchema.parse(await response.json());
}

async function createUser(name: string, email: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email, passwordHash: '!' },
  });
}

describe('task checklist (UL-281)', () => {
  it('adds items in order, marks, unmarks and deletes them, and the task GET carries them', async () => {
    const { workspace } = await fixture();
    expect((await getTask(workspace.slug)).checklist).toEqual([]);

    const texts = ['Write the migration', 'Add the endpoints', 'Show the block'];
    const added = [];
    for (const text of texts) {
      const response = await addItem(workspace.slug, `  ${text}  `);
      expect(response.status).toBe(201);
      added.push(ChecklistItemSchema.parse(await response.json()));
    }
    expect(added.map(({ text, done }) => ({ text, done }))).toEqual(
      texts.map((text) => ({ text, done: false })),
    );
    // Fractional keys grow with every append; the database orders them the same way.
    expect([...added.map(({ position }) => position)].sort()).toEqual(
      added.map(({ position }) => position),
    );
    expect((await getTask(workspace.slug)).checklist?.map(({ text }) => text)).toEqual(texts);

    const marked = await call('PATCH', `${checklistPath(workspace.slug)}/${added[1]!.id}`, {
      done: true,
    });
    expect(marked.status).toBe(200);
    expect(ChecklistItemSchema.parse(await marked.json())).toMatchObject({
      id: added[1]!.id,
      done: true,
    });
    // Setting the same mark again is harmless: the request names the value, not a toggle.
    const again = await call('PATCH', `${checklistPath(workspace.slug)}/${added[1]!.id}`, {
      done: true,
    });
    expect(again.status).toBe(200);
    expect((await getTask(workspace.slug)).checklist?.map(({ done }) => done)).toEqual([
      false,
      true,
      false,
    ]);

    const unmarked = await call('PATCH', `${checklistPath(workspace.slug)}/${added[1]!.id}`, {
      done: false,
    });
    expect(ChecklistItemSchema.parse(await unmarked.json()).done).toBe(false);

    const deleted = await call('DELETE', `${checklistPath(workspace.slug)}/${added[0]!.id}`);
    expect(deleted.status).toBe(204);
    const gone = await call('DELETE', `${checklistPath(workspace.slug)}/${added[0]!.id}`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: 'task.checklist_item_not_found' });

    // An item appended after a deletion still lands at the end.
    await addItem(workspace.slug, 'Write the tests');
    const task = await getTask(workspace.slug);
    expect(task.checklist?.map(({ text }) => text)).toEqual([
      'Add the endpoints',
      'Show the block',
      'Write the tests',
    ]);
    // Checklist changes write no history and leave the task version alone.
    expect(task.version).toBe(1);
    expect(await stand.prisma.taskEvent.count({ where: { taskId: task.id } })).toBe(0);
  });

  it('keeps every concurrent append, each with its own position', async () => {
    const { workspace } = await fixture();
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) => addItem(workspace.slug, `Item ${String(index)}`)),
    );
    expect(responses.map(({ status }) => status)).toEqual(Array(8).fill(201));
    const checklist = (await getTask(workspace.slug)).checklist ?? [];
    expect(checklist).toHaveLength(8);
    expect(new Set(checklist.map(({ position }) => position)).size).toBe(8);
  });

  it('refuses an item past the limit with 409', async () => {
    const { workspace, task } = await fixture();
    await stand.prisma.checklistItem.createMany({
      data: Array.from({ length: CHECKLIST_MAX_ITEMS }, (_, index) => ({
        taskId: task.id,
        text: `Item ${String(index)}`,
        position: `a${String(index).padStart(3, '0')}`,
      })),
    });
    const response = await addItem(workspace.slug, 'One too many');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'task.checklist_full' });
  });

  it('validates the item text and the mark', async () => {
    const { workspace } = await fixture();
    for (const body of [{ text: '   ' }, { text: 'x'.repeat(301) }, { text: 'a', extra: 1 }, {}]) {
      const response = await call('POST', checklistPath(workspace.slug), body);
      expect(response.status).toBe(400);
      ValidationErrorResponse.parse(await response.json());
    }
    const item = ChecklistItemSchema.parse(await (await addItem(workspace.slug, 'Item')).json());
    const invalid = await call('PATCH', `${checklistPath(workspace.slug)}/${item.id}`, {
      done: 'yes',
    });
    expect(invalid.status).toBe(400);
  });

  it('forbids a visible workspace admin outside the project and hides it from a member', async () => {
    const { workspace } = await fixture();
    const item = ChecklistItemSchema.parse(await (await addItem(workspace.slug, 'Item')).json());

    const admin = await createUser(
      'Workspace admin',
      `checklist-admin-${workspace.slug}@users.invalid`,
    );
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    const itemPath = `${checklistPath(workspace.slug)}/${item.id}`;
    for (const response of [
      await addItem(workspace.slug, 'Admin item', admin.id),
      await call('PATCH', itemPath, { done: true }, admin.id),
      await call('DELETE', itemPath, undefined, admin.id),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'task.write_forbidden' });
    }

    const member = await createUser(
      'Workspace member',
      `checklist-member-${workspace.slug}@users.invalid`,
    );
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    const hidden = await addItem(workspace.slug, 'Hidden item', member.id);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'project.not_found' });

    const checklist = (await getTask(workspace.slug)).checklist ?? [];
    expect(checklist).toEqual([item]);
  });

  it('answers 404 for a missing task and for an item of another task', async () => {
    const { workspace, project, task } = await fixture();
    for (const taskKey of ['WEB-2', 'PL-1']) {
      const response = await call('POST', checklistPath(workspace.slug, taskKey), { text: 'x' });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'task.not_found' });
    }

    const other = await stand.prisma.task.create({
      data: {
        projectId: project.id,
        number: 2,
        title: 'Other task',
        authorId: DEFAULT_AUTHOR_ID,
        columnId: (await stand.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).columnId,
        position: 'a1',
      },
    });
    const foreign = await stand.prisma.checklistItem.create({
      data: { taskId: other.id, text: 'Foreign', position: 'a0' },
    });
    const patched = await call('PATCH', `${checklistPath(workspace.slug)}/${foreign.id}`, {
      done: true,
    });
    expect(patched.status).toBe(404);
    expect(await patched.json()).toMatchObject({ code: 'task.checklist_item_not_found' });
    const deleted = await call('DELETE', `${checklistPath(workspace.slug)}/${foreign.id}`);
    expect(deleted.status).toBe(404);
    expect(await stand.prisma.checklistItem.count({ where: { id: foreign.id } })).toBe(1);
  });
});
