// UL-309: the hourly scan for near deadlines against real Postgres. The assignee of a task due
// within 24 hours gets exactly one `task.due_soon` outbox event per UTC date of the deadline,
// however often and by however many workers the scan runs.
import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { TaskDueSoonPayloadSchema } from '../../src/core/outbox/outbox-events.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { ColumnCategory } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { TaskDeadlineProcessor } from '../../src/modules/tasks/task-deadline.processor.js';
import { TaskDeadlineRepository } from '../../src/modules/tasks/task-deadline.repository.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const inHours = (hours: number) => new Date(Date.now() + hours * HOUR_MS);
const utcDate = (at: Date) => at.toISOString().slice(0, 10);
/** Midnight UTC of the date `days` after that of `at`, as a `date` column takes it. */
const dateColumn = (at: Date, days = 0) =>
  new Date(Date.parse(`${utcDate(at)}T00:00:00.000Z`) + days * DAY_MS);

/** A worker of its own: its processor, repository and outbox. */
function worker() {
  const prisma = stand.prisma as unknown as PrismaService;
  const outbox = new OutboxService(new OutboxRepository(prisma));
  const repository = new TaskDeadlineRepository(prisma, outbox);
  // The queue is only used to register the scheduler at bootstrap, which the test never does.
  return { outbox, processor: new TaskDeadlineProcessor(repository, {} as Queue) };
}

const scan = () => worker().processor.process();

async function board() {
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const columnId = (category: ColumnCategory) =>
    project.boardColumns.find((column) => column.category === category)!.id;
  const bob = await stand.prisma.user.create({
    data: { name: 'Bob', email: `${slug}@users.invalid`, passwordHash: '!' },
  });
  let number = 0;
  const taskData = (
    dueAt: Date | null,
    { assigneeId = bob.id, category = 'TODO' }: Partial<TaskOptions> = {},
  ) => {
    number += 1;
    return {
      projectId: project.id,
      number,
      title: `Task ${String(number)}`,
      authorId: DEFAULT_AUTHOR_ID,
      assigneeId,
      columnId: columnId(category),
      position: `b${String(number).padStart(6, '0')}`,
      dueAt,
    };
  };
  const addTask = (dueAt: Date | null, options?: Partial<TaskOptions>) =>
    stand.prisma.task.create({ data: taskData(dueAt, options) });
  return { workspace, project, bob, taskData, addTask };
}

interface TaskOptions {
  assigneeId: string | null;
  category: ColumnCategory;
}

async function events() {
  const rows = await stand.prisma.outbox.findMany({
    where: { type: 'task.due_soon' },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => TaskDueSoonPayloadSchema.parse(row.payload));
}

const reminders = () => stand.prisma.taskDueReminder.count();

describe('the scan for near deadlines', () => {
  it('writes one event for the assignee, and none when it runs again', async () => {
    const { workspace, project, bob, addTask } = await board();
    const dueAt = inHours(23);
    const task = await addTask(dueAt);

    expect(await scan()).toEqual({ outcome: 'scanned', announced: 1, deleted: 0 });
    expect(await scan()).toEqual({ outcome: 'scanned', announced: 0, deleted: 0 });

    expect(await events()).toEqual([
      {
        dedupeKey: `due:${task.id}:${utcDate(dueAt)}`,
        task: { id: task.id, key: 'WEB-1', title: 'Task 1' },
        project: { id: project.id, key: 'WEB' },
        workspaceId: workspace.id,
        assignee: { id: bob.id, name: 'Bob' },
        dueAt: dueAt.toISOString(),
      },
    ]);
    expect(await reminders()).toBe(1);
  });

  it(
    'writes one event when two workers scan at the same time',
    async () => {
      const { addTask } = await board();
      await addTask(inHours(23));
      const first = worker();
      const second = worker();

      // The first worker has claimed the task and holds its transaction open before the event.
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const add = first.outbox.add.bind(first.outbox);
      const held = vi.spyOn(first.outbox, 'add').mockImplementation(async (...args) => {
        await released;
        return add(...args);
      });
      const runs = [first.processor.process()];
      try {
        await waitFor(() => {
          expect(held).toHaveBeenCalledOnce();
        });
        runs.push(second.processor.process());
        // The second one queues on the same key: it saw the task as not announced yet.
        await waitFor(async () => {
          const blocked = await stand.prisma.$queryRaw<unknown[]>`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(blocked).toHaveLength(1);
        });
      } finally {
        release();
        await Promise.allSettled(runs);
      }

      expect((await Promise.all(runs)).map(({ announced }) => announced)).toEqual([1, 0]);
      expect(await events()).toHaveLength(1);
      expect(await reminders()).toBe(1);
    },
    caseTimeout(2),
  );

  it('skips a task without an assignee, a done one, a far deadline, a passed one and none', async () => {
    const { addTask } = await board();
    await addTask(inHours(23), { assigneeId: null });
    await addTask(inHours(23), { category: 'DONE' });
    await addTask(inHours(25));
    await addTask(new Date(Date.now() - 60_000));
    await addTask(null);

    expect(await scan()).toMatchObject({ announced: 0 });
    expect(await events()).toEqual([]);
    expect(await reminders()).toBe(0);
  });

  it('skips a deactivated assignee, and announces once the account is active again', async () => {
    const { bob, addTask } = await board();
    await addTask(inHours(23));
    const setDeactivated = (deactivatedAt: Date | null) =>
      stand.prisma.user.update({ where: { id: bob.id }, data: { deactivatedAt } });

    await setDeactivated(new Date());
    expect(await scan()).toMatchObject({ announced: 0 });
    expect(await events()).toEqual([]);
    expect(await reminders()).toBe(0);

    await setDeactivated(null);
    expect(await scan()).toMatchObject({ announced: 1 });
    expect(await events()).toHaveLength(1);
  });

  it('announces a deadline moved to another UTC date again, once', async () => {
    const { bob, addTask } = await board();
    const dueAt = inHours(23);
    const task = await addTask(dueAt);
    // The deadline was a day earlier when it was announced, then it was moved.
    await stand.prisma.taskDueReminder.create({
      data: { taskId: task.id, assigneeId: bob.id, dueDate: dateColumn(dueAt, -1) },
    });

    await scan();
    await scan();

    expect((await events()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      `due:${task.id}:${utcDate(dueAt)}`,
    ]);
    expect(await reminders()).toBe(2);
  });

  it('stays silent about a deadline moved within the same UTC date', async () => {
    const { addTask } = await board();
    // Midnight UTC splits the next 24 hours in two; the longer part has at least 12 hours.
    const now = Date.now();
    const midnight = dateColumn(new Date(now), 1).getTime();
    const [from, to] = midnight - now >= DAY_MS / 2 ? [now, midnight] : [midnight, now + DAY_MS];
    const task = await addTask(new Date(from + (to - from) / 3));
    await scan();

    await stand.prisma.task.update({
      where: { id: task.id },
      data: { dueAt: new Date(from + ((to - from) * 2) / 3) },
    });

    expect(await scan()).toMatchObject({ announced: 0 });
    expect(await events()).toHaveLength(1);
  });

  it('writes a new assignee their own event', async () => {
    const { bob, addTask } = await board();
    const task = await addTask(inHours(23));
    await scan();
    await stand.prisma.task.update({
      where: { id: task.id },
      data: { assigneeId: DEFAULT_AUTHOR_ID },
    });

    await scan();
    await scan();

    expect((await events()).map(({ assignee }) => assignee.id)).toEqual([
      bob.id,
      DEFAULT_AUTHOR_ID,
    ]);
  });

  it('rolls the whole batch back when an event cannot be written, and the next scan sends it', async () => {
    const { addTask } = await board();
    await addTask(inHours(1));
    await addTask(inHours(2));
    const failing = worker();
    const add = failing.outbox.add.bind(failing.outbox);
    vi.spyOn(failing.outbox, 'add')
      .mockImplementationOnce((...args) => add(...args))
      .mockRejectedValueOnce(new Error('outbox write failed'));

    await expect(failing.processor.process()).rejects.toThrow('outbox write failed');
    expect(await events()).toEqual([]);
    expect(await reminders()).toBe(0);

    expect(await scan()).toMatchObject({ announced: 2 });
    expect(await events()).toHaveLength(2);
  });

  it('announces more tasks than one batch holds, each once', async () => {
    const { taskData } = await board();
    const dueAt = inHours(23);
    await stand.prisma.task.createMany({
      data: Array.from({ length: 1_200 }, () => taskData(dueAt)),
    });

    expect(await scan()).toMatchObject({ announced: 1_200 });

    const written = await events();
    expect(written).toHaveLength(1_200);
    expect(new Set(written.map(({ task }) => task.id)).size).toBe(1_200);
  }, 60_000);
});

describe('reminder rows', () => {
  it('go with their task', async () => {
    const { addTask } = await board();
    const task = await addTask(inHours(23));
    await scan();
    expect(await reminders()).toBe(1);

    await stand.prisma.task.delete({ where: { id: task.id } });
    expect(await reminders()).toBe(0);
  });

  it('are deleted a week after the date of their deadline', async () => {
    const { bob, addTask } = await board();
    const task = await addTask(null);
    const today = new Date();
    const kept = dateColumn(today, -6);
    await stand.prisma.taskDueReminder.createMany({
      data: [dateColumn(today, -9), kept].map((dueDate) => ({
        taskId: task.id,
        assigneeId: bob.id,
        dueDate,
      })),
    });

    expect(await scan()).toMatchObject({ deleted: 1 });
    expect(await stand.prisma.taskDueReminder.findMany({ select: { dueDate: true } })).toEqual([
      { dueDate: kept },
    ]);
  });
});
