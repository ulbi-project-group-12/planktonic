import type { MoveTaskRequest, UpdateTaskRequest, WorkspaceSlug } from '@app/contracts';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  ProjectKey,
  TASK_MOVED_EVENT,
  TASK_UPDATED_EVENT,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { ChecklistRepository } from './checklist.repository.js';
import type { TaskFilesRepository } from './task-files.repository.js';
import type { TaskRow, TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

const slug = 'team' as WorkspaceSlug;
const userId = '019a8f00-0000-7000-8000-000000000001';
const columnId = '019a8f00-0000-7000-8000-000000000002';
const task: TaskRow = {
  id: '019a8f00-0000-7000-8000-000000000003',
  number: 1,
  title: 'Edited',
  description: '',
  version: 2,
  position: 'a0',
  createdAt: new Date(),
  sourceMessageId: null,
  threadRootId: null,
  threadRoot: null,
  sourceMessage: null,
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null,
  project: { key: 'WEB' },
  author: { id: userId, name: 'Author' },
  column: { id: columnId, name: 'Done', category: 'DONE' },
  assignee: null,
};
const edit: UpdateTaskRequest = { version: 1, title: 'Edited' };
const move: MoveTaskRequest = { version: 1, toColumnId: columnId, beforeId: null, afterId: null };

function deadlockError() {
  return new Prisma.PrismaClientKnownRequestError('deadlock detected', {
    code: 'P2034',
    clientVersion: 'test',
  });
}

function setup() {
  const updateTask = vi.fn<TasksRepository['updateTask']>();
  const moveTask = vi.fn<TasksRepository['moveTask']>();
  const can = vi.fn<AccessService['can']>().mockResolvedValue(true);
  const publish = vi.fn<RealtimePublisher['publishToTaskReaders']>().mockResolvedValue();
  const service = new TasksService(
    {
      findWorkspaceBySlug: () => Promise.resolve({ id: 'workspace' }),
      findProjectByKey: () => Promise.resolve({ id: 'project', key: ProjectKey.parse('WEB') }),
      updateTask,
      moveTask,
    } as unknown as TasksRepository,
    { can } as unknown as AccessService,
    { listForTask: () => Promise.resolve([]) } as unknown as ChecklistRepository,
    { listForTask: () => Promise.resolve([]) } as unknown as TaskFilesRepository,
    { publishToTaskReaders: publish } as unknown as RealtimePublisher,
  );
  return {
    updateTask,
    moveTask,
    can,
    publish,
    columnsChanged: () =>
      service.publishColumnsChanged(slug, { id: 'project', key: ProjectKey.parse('WEB') }),
    update: (input = edit) => service.updateTask(slug, 'WEB', 'WEB-1', input, userId),
    move: () => service.moveTask(slug, 'WEB', 'WEB-1', move, userId),
  };
}

describe('TasksService and a deadlock (UL-807)', () => {
  it.each(['update', 'move'] as const)(
    'runs the %s again, access checks included, and publishes once',
    async (action) => {
      const context = setup();
      context.updateTask
        .mockRejectedValueOnce(deadlockError())
        .mockResolvedValueOnce({ status: 'updated', task, announced: true });
      context.moveTask
        .mockRejectedValueOnce(deadlockError())
        .mockResolvedValueOnce({ status: 'moved', task, columnChanged: true });

      await expect(context[action]()).resolves.toMatchObject({ key: 'WEB-1', version: 2 });

      expect(context[`${action}Task`]).toHaveBeenCalledTimes(2);
      expect(context.can).toHaveBeenCalledTimes(4); // project.read + project.task.write, twice
      const events =
        action === 'move' ? [TASK_MOVED_EVENT, TASK_UPDATED_EVENT] : [TASK_UPDATED_EVENT];
      expect(context.publish.mock.calls).toEqual(
        events.map((event) => [
          { projectId: 'project' },
          event,
          expect.objectContaining({ version: 2 }) as unknown,
        ]),
      );
    },
  );

  it.each(['update', 'move'] as const)(
    'refuses the repeated %s when the right to write is gone by then',
    async (action) => {
      const context = setup();
      context[`${action}Task`].mockRejectedValueOnce(deadlockError());
      context.can.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      context.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      await expect(context[action]()).rejects.toMatchObject({ status: 403 });

      expect(context[`${action}Task`]).toHaveBeenCalledOnce();
      expect(context.publish).not.toHaveBeenCalled();
    },
  );
});

describe('TasksService and task:updated of an edit (UL-817)', () => {
  it.each([
    { title: 'Edited' },
    { columnId },
    { assigneeId: userId },
    { assigneeId: null },
    { priority: 'HIGH' },
    { dueAt: '2099-12-20T15:00:00.000Z' },
    { dueAt: null },
  ] as const)(
    'publishes once for a real change of %j, with nothing beyond the plaque',
    async (change) => {
      const context = setup();
      context.updateTask.mockResolvedValueOnce({ status: 'updated', task, announced: true });

      await context.update({ version: 1, ...change });

      expect(context.publish).toHaveBeenCalledExactlyOnceWith(
        { projectId: 'project' },
        TASK_UPDATED_EVENT,
        {
          workspaceSlug: slug,
          task: { key: 'WEB-1', projectKey: 'WEB', title: 'Edited', status: 'DONE' },
          version: 2,
        },
      );
    },
  );

  it.each([
    { description: 'Steps' },
    // The other fields are sent at the values the task already has: only the description changed.
    { description: 'Steps', priority: 'MEDIUM', assigneeId: null, dueAt: null },
  ] as const)(
    'publishes nothing when the repository changed only the description: %j',
    async (change) => {
      const context = setup();
      context.updateTask.mockResolvedValueOnce({ status: 'updated', task, announced: false });

      await context.update({ version: 1, ...change });

      expect(context.publish).not.toHaveBeenCalled();
    },
  );

  it('publishes nothing for an edit that changed nothing', async () => {
    const context = setup();
    context.updateTask.mockResolvedValueOnce({ status: 'unchanged', task });

    await context.update({ version: 2, assigneeId: null, priority: 'MEDIUM', dueAt: null });

    expect(context.publish).not.toHaveBeenCalled();
  });
});

describe('TasksService and the live board (UL-299)', () => {
  it('publishes where the card stands, without its content, for a move inside its column', async () => {
    const context = setup();
    context.moveTask.mockResolvedValueOnce({ status: 'moved', task, columnChanged: false });

    await context.move();

    expect(context.publish).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'project' },
      TASK_MOVED_EVENT,
      {
        workspaceSlug: slug,
        projectKey: 'WEB',
        taskId: task.id,
        taskKey: 'WEB-1',
        columnId,
        position: 'a0',
        version: 2,
      },
    );
  });

  it.each([
    [409, { status: 'conflict', task }],
    [400, { status: 'move_neighbors_not_adjacent' }],
    [404, { status: 'task_not_found' }],
  ] as const)('publishes nothing for a move refused with %i', async (status, outcome) => {
    const context = setup();
    context.moveTask.mockResolvedValueOnce(outcome);

    await expect(context.move()).rejects.toMatchObject({ status });

    expect(context.publish).not.toHaveBeenCalled();
  });

  it('tells the task readers of the project that its columns changed', async () => {
    const context = setup();

    await context.columnsChanged();

    expect(context.publish).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'project' },
      BOARD_COLUMNS_CHANGED_EVENT,
      { workspaceSlug: slug, projectKey: 'WEB' },
    );
  });
});
