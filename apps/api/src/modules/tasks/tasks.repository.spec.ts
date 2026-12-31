// UL-391: which task writes tell the search index, and that they do it in their own transaction. The
// SQL and the locks of these writes run in test/integration (tasks, task-move, ai-index-tasks).
import { describe, expect, it, vi } from 'vitest';
import type { UpdateTaskRequest } from '@app/contracts';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { TasksRepository } from './tasks.repository.js';

const TODO = { id: 'todo', name: 'To do', category: 'TODO' };
const DONE = { id: 'done', name: 'Done', category: 'DONE' };
const task = {
  id: 'task-1',
  number: 1,
  title: 'Release',
  description: 'Soon',
  version: 1,
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null as string | null,
  project: { key: 'WEB' },
  column: TODO,
  assignee: null,
};
const access = { canRead: () => true, canWrite: () => true };

function setup(before: Partial<typeof task> = {}) {
  const tx = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('workspace_members')) return Promise.resolve([{ role: 'MEMBER' }]);
      if (sql.includes('project_members')) {
        return Promise.resolve([{ role: 'MEMBER', id: 'ann', name: 'Ann' }]);
      }
      if (sql.includes('UPDATE projects')) return Promise.resolve([{ key: 'WEB', task_seq: 1 }]);
      if (sql.includes('FROM tasks\n        WHERE project_id')) {
        return Promise.resolve([{ id: task.id }]);
      }
      if (sql.includes('WITH b AS')) {
        return Promise.resolve([{ before: null, after: null, between: 0 }]);
      }
      if (sql.includes('FROM board_columns')) {
        return Promise.resolve([values.includes(DONE.id) ? DONE : TODO]);
      }
      return Promise.resolve([{ id: task.id }]);
    },
    task: {
      create: () => Promise.resolve({ ...task }),
      findUniqueOrThrow: () => Promise.resolve({ ...task, ...before }),
      findFirst: () => Promise.resolve(null),
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    taskEvent: { create: () => Promise.resolve({}), createMany: () => Promise.resolve({}) },
    user: { findUniqueOrThrow: () => Promise.resolve({ id: 'u', name: 'U' }) },
  };
  const add = vi.fn<(tx: unknown, type: string, payload: object) => Promise<{ id: string }>>(() =>
    Promise.resolve({ id: 'row' }),
  );
  const repository = new TasksRepository(
    {
      $transaction: <T>(run: (client: unknown) => Promise<T>) => run(tx),
    } as unknown as PrismaService,
    { add } as unknown as OutboxService,
  );
  /** The `ai.index.task` rows, each written with the client of the transaction. */
  const indexed = () =>
    add.mock.calls
      .filter(([, type]) => type === 'ai.index.task')
      .map(([client, , payload]) => {
        expect(client).toBe(tx);
        return payload;
      });
  const update = (input: Omit<UpdateTaskRequest, 'version'>) =>
    repository.updateTask('w', 'p', 1, { version: 1, ...input }, 'u', access);
  const move = (toColumnId: string) =>
    repository.moveTask(
      'w',
      'p',
      1,
      { version: 1, toColumnId, beforeId: null, afterId: null },
      'u',
      access,
    );
  return { repository, indexed, update, move };
}

const ONE = [{ taskId: task.id }];

describe('TasksRepository and the search index (UL-391)', () => {
  it('writes ai.index.task for a new task', async () => {
    const { repository, indexed } = setup();
    const result = await repository.createTask(
      'w',
      'p',
      { title: 'Release', description: '' },
      'u',
      () => true,
    );
    expect(result.status).toBe('created');
    expect(indexed()).toEqual(ONE);
  });

  it.each([
    ['the title', { title: 'Ship' }],
    ['the description', { description: 'Later' }],
    ['the blocked reason', { blockedReason: 'No certificate' }],
    ['the column', { columnId: DONE.id }],
  ])('writes one when a PATCH changes %s', async (_what, input) => {
    const { update, indexed } = setup();
    await expect(update(input)).resolves.toMatchObject({ status: 'updated' });
    expect(indexed()).toEqual(ONE);
  });

  it('writes one when a task is unblocked', async () => {
    const { update, indexed } = setup({ blockedReason: 'No certificate' });
    await update({ blockedReason: null });
    expect(indexed()).toEqual(ONE);
  });

  it.each([
    ['the assignee', { assigneeId: 'ann' }],
    ['the priority', { priority: 'HIGH' as const }],
    ['the deadline', { dueAt: '2026-12-31T00:00:00.000Z' }],
  ])('writes none when a PATCH changes only %s', async (_what, input) => {
    const { update, indexed } = setup();
    await expect(update(input)).resolves.toMatchObject({ status: 'updated' });
    expect(indexed()).toEqual([]);
  });

  it('writes none for a PATCH that sends what is there', async () => {
    const { update, indexed } = setup();
    await update({ title: task.title, columnId: TODO.id });
    expect(indexed()).toEqual([]);
  });

  it('writes one for a move to another column', async () => {
    const { move, indexed } = setup();
    await expect(move(DONE.id)).resolves.toMatchObject({ status: 'moved', columnChanged: true });
    expect(indexed()).toEqual(ONE);
  });

  it('writes none for a move inside a column', async () => {
    const { move, indexed } = setup();
    await expect(move(TODO.id)).resolves.toMatchObject({ status: 'moved', columnChanged: false });
    expect(indexed()).toEqual([]);
  });
});
