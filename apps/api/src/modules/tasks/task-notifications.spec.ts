import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import {
  TaskAssignedPayloadSchema,
  TaskBlockedPayloadSchema,
  TaskDueSoonPayloadSchema,
} from '../../core/outbox/outbox-events.js';
import type { NotificationEventsService } from '../notifications/notification-events.service.js';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { NotificationLevelRepository } from '../notifications/notification-level.repository.js';
import { NotificationService } from '../notifications/notification.service.js';
import type {
  NotificationInsert,
  NotificationsRepository,
} from '../notifications/notifications.repository.js';
import { TaskAssignedProcessor } from './task-assigned.processor.js';
import { TaskBlockedProcessor } from './task-blocked.processor.js';
import { TaskDueSoonProcessor } from './task-due-soon.processor.js';
import type { NotifiedTask, TaskNotifierRepository } from './task-notifier.repository.js';
import { TaskNotifierService } from './task-notifier.service.js';

const TASK = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const BOB = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';
const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
const PROJECT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec4';
const WORKSPACE = '0198e99f-5b4d-7b3f-b58f-0e675c876ec5';
const JOB = '0198e99f-5b4d-7b3f-b58f-0e675c876ec6';
const NOW = new Date('2026-12-23T08:00:00.000Z');
const DUE_AT = '2026-12-23T12:00:00.000Z';

const subject = {
  task: { id: TASK, key: 'WEB-1', title: 'Secret plan', version: 2 },
  project: { id: PROJECT, key: 'WEB' },
  workspaceId: WORKSPACE,
  assignee: { id: BOB, name: 'Bob' },
};
const assigned = TaskAssignedPayloadSchema.parse({
  ...subject,
  dedupeKey: `task.assigned:${TASK}:2`,
  previousAssignee: { id: ANN, name: 'Ann' },
  assignedBy: { id: ANN, name: 'Ann' },
  assignedAt: NOW.toISOString(),
});
const blocked = TaskBlockedPayloadSchema.parse({
  ...subject,
  dedupeKey: `task.blocked:${TASK}:2`,
  blockedBy: { id: ANN, name: 'Ann' },
  blockedAt: NOW.toISOString(),
});
const dueSoon = TaskDueSoonPayloadSchema.parse({
  ...subject,
  dedupeKey: `due:${TASK}:2026-12-23`,
  dueAt: DUE_AT,
});

/** The three processors over the real `notify()`; the database is a set of written rows. */
function setup(overrides: Partial<NotifiedTask> | null = {}, readable = true) {
  const task: NotifiedTask | null = overrides && {
    projectId: PROJECT,
    workspaceId: WORKSPACE,
    assigneeId: BOB,
    blocked: true,
    done: false,
    dueAt: new Date(DUE_AT),
    ...overrides,
  };
  const rows: NotificationInsert[] = [];
  const insertUnlessDuplicate = vi.fn((row: NotificationInsert) => {
    const isNew = !rows.some(
      (known) => known.userId === row.userId && known.dedupeKey === row.dedupeKey,
    );
    if (isNew) rows.push(row);
    return Promise.resolve(isNew ? row.dedupeKey : null);
  });
  const findTask = vi.fn().mockResolvedValue(task);
  const can = vi.fn().mockResolvedValue(readable);
  const publishNew = vi.fn().mockResolvedValue(undefined);
  const notifier = new TaskNotifierService(
    { findTask } as unknown as TaskNotifierRepository,
    { can } as unknown as AccessService,
    new NotificationService(
      { insertUnlessDuplicate } as unknown as NotificationsRepository,
      {} as NotificationLevelRepository,
      {} as OutboxService,
    ),
    { publishNew } as unknown as NotificationEventsService,
  );
  const processors = {
    task_assigned: new TaskAssignedProcessor(notifier),
    task_blocked: new TaskBlockedProcessor(notifier),
    task_due_soon: new TaskDueSoonProcessor(notifier),
  };
  const run = (type: keyof typeof processors, id: string | undefined = JOB, data?: object) =>
    processors[type].process({ id, data: { ...payloads[type], ...data } } as unknown as Job);
  return { run, processors, rows, insertUnlessDuplicate, findTask, can, publishNew };
}

const payloads = { task_assigned: assigned, task_blocked: blocked, task_due_soon: dueSoon };
const types = ['task_assigned', 'task_blocked', 'task_due_soon'] as const;
const keys = {
  task_assigned: `assign:${TASK}:${BOB}:${JOB}`,
  task_blocked: `block:${TASK}:${JOB}`,
  task_due_soon: `due:${TASK}:2026-12-23`,
};

const spyOnLog = () => vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
let log: ReturnType<typeof spyOnLog>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  log = spyOnLog();
});

afterEach(() => {
  // Whatever happened, no title in a log line.
  expect(JSON.stringify(log.mock.calls)).not.toContain('Secret plan');
  log.mockRestore();
  vi.useRealTimers();
});

describe('task notifications (UL-345)', () => {
  it.each([
    ['task_assigned', ANN, {}],
    ['task_blocked', ANN, {}],
    ['task_due_soon', null, { dueAt: DUE_AT }],
  ] as const)(
    '%s notifies the assignee and copies nothing of the task',
    async (type, actorId, payload) => {
      const { run, rows, can, publishNew } = setup();

      await expect(run(type)).resolves.toEqual({ outcome: 'created', dedupeKey: keys[type] });

      expect(rows).toEqual([
        {
          userId: BOB,
          workspaceId: WORKSPACE,
          actorId,
          type,
          entityType: 'TASK',
          entityId: TASK,
          payload,
          dedupeKey: keys[type],
          groupKey: null,
        },
      ]);
      expect(can).toHaveBeenCalledWith({ id: BOB }, 'project.task.read', {
        workspaceId: WORKSPACE,
        projectId: PROJECT,
      });
      expect(publishNew).toHaveBeenCalledExactlyOnceWith([{ userId: BOB, dedupeKey: keys[type] }]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('WEB-1'));
    },
  );

  it.each(types)('%s: the same job again writes and announces nothing', async (type) => {
    const { run, rows, publishNew } = setup();
    await run(type);
    // A redelivery comes later: a key made of the clock would differ.
    vi.setSystemTime(NOW.getTime() + 60_000);

    await expect(run(type)).resolves.toEqual({ outcome: 'duplicate', dedupeKey: keys[type] });

    expect(rows).toHaveLength(1);
    expect(publishNew).toHaveBeenCalledTimes(1);
  });

  it.each(types)('%s: a failed write fails the job, and its retry writes one row', async (type) => {
    const { run, rows, insertUnlessDuplicate, publishNew } = setup();
    insertUnlessDuplicate.mockRejectedValueOnce(new Error('database down'));

    await expect(run(type)).rejects.toThrow('database down');
    expect(publishNew).not.toHaveBeenCalled();
    await expect(run(type)).resolves.toMatchObject({ outcome: 'created' });

    expect(rows).toHaveLength(1);
    expect(publishNew).toHaveBeenCalledTimes(1);
  });

  it.each(types)('%s: a failed read fails the job instead of skipping it', async (type) => {
    const { run, findTask, can } = setup();
    findTask.mockRejectedValueOnce(new Error('database down'));
    await expect(run(type)).rejects.toThrow('database down');
    can.mockRejectedValueOnce(new Error('database down'));
    await expect(run(type)).rejects.toThrow('database down');
  });

  it.each(types)('%s skips a task that is gone, reassigned or not readable', async (type) => {
    for (const [reason, context] of [
      ['task_gone', setup(null)],
      ['not_assignee', setup({ assigneeId: ANN })],
      ['not_assignee', setup({ assigneeId: null })],
      ['no_access', setup({}, false)],
    ] as const) {
      await expect(context.run(type)).resolves.toEqual({
        outcome: 'skipped',
        reason,
        dedupeKey: keys[type],
      });
      expect(context.rows).toEqual([]);
      expect(context.publishNew).not.toHaveBeenCalled();
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining(reason));
    }
  });

  it.each(['task_assigned', 'task_blocked'] as const)(
    '%s needs the job id: a key without it would not name the event',
    async (type) => {
      const { processors, rows } = setup();
      const job = { id: undefined, data: payloads[type] } as unknown as Job;

      await expect(processors[type].process(job)).rejects.toThrow('no id');
      expect(rows).toEqual([]);
    },
  );
});

describe('task_assigned', () => {
  it('notifies nobody about a task they assigned to themselves', async () => {
    const { run, rows, publishNew } = setup();

    await expect(
      run('task_assigned', JOB, { assignedBy: { id: BOB, name: 'Bob' } }),
    ).resolves.toMatchObject({ outcome: 'own_action' });

    expect(rows).toEqual([]);
    expect(publishNew).not.toHaveBeenCalled();
  });

  it('tells of a second assignment to the same person', async () => {
    const { run, rows } = setup();
    await run('task_assigned');
    await run('task_assigned', '0198e99f-5b4d-7b3f-b58f-0e675c876ec7');
    expect(rows).toHaveLength(2);
  });

  it('rejects a payload without the people the notification needs', () => {
    for (const broken of [{ assignedBy: undefined }, { assignee: null }]) {
      expect(TaskAssignedPayloadSchema.safeParse({ ...assigned, ...broken }).success).toBe(false);
    }
  });
});

describe('task_blocked', () => {
  it('skips a task that is not blocked any more', async () => {
    const { run, rows } = setup({ blocked: false });
    await expect(run('task_blocked')).resolves.toMatchObject({ reason: 'not_blocked' });
    expect(rows).toEqual([]);
  });
});

describe('task_due_soon', () => {
  it.each([
    ['task_done', { done: true }],
    ['deadline_changed', { dueAt: new Date('2026-12-24T00:00:00.000Z') }],
    ['deadline_changed', { dueAt: null }],
  ] as const)('skips with %s: %o', async (reason, overrides) => {
    const { run, rows } = setup(overrides);
    await expect(run('task_due_soon')).resolves.toMatchObject({ outcome: 'skipped', reason });
    expect(rows).toEqual([]);
  });

  it('tells of the current deadline when it moved within the same UTC day', async () => {
    // The scan announces a day once, so skipping this event would lose the notice.
    const moved = new Date('2026-12-23T23:59:59.999Z');
    const { run, rows } = setup({ dueAt: moved });

    await expect(run('task_due_soon')).resolves.toEqual({
      outcome: 'created',
      dedupeKey: keys.task_due_soon,
    });
    expect(rows[0]?.payload).toMatchObject({ dueAt: moved.toISOString() });
  });

  it('skips a deadline that moved within the day and has passed', async () => {
    const { run, rows } = setup({ dueAt: new Date(NOW.getTime() - 1) });
    await expect(run('task_due_soon')).resolves.toMatchObject({ reason: 'overdue' });
    expect(rows).toEqual([]);
  });

  it('skips a deadline that passed while the event waited, to the millisecond', async () => {
    const { run, rows } = setup();
    vi.setSystemTime(new Date(DUE_AT));
    await expect(run('task_due_soon')).resolves.toMatchObject({ reason: 'overdue' });
    expect(rows).toEqual([]);

    vi.setSystemTime(Date.parse(DUE_AT) - 1);
    await expect(run('task_due_soon')).resolves.toMatchObject({ outcome: 'created' });
  });
});
