// UL-345: from a task's outbox event to the assignee's notification, against a real Postgres. The
// same event twice, also at the same moment, leaves one row (the unique index); an event that is no
// longer true writes none; the center names the task only to whoever may read it now. Run with
// `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  NotificationUnreadCountResponse,
} from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { OUTBOX_EVENTS } from '../../src/core/outbox/outbox-events.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { NotificationCenterService } from '../../src/modules/notifications/notification-center.service.js';
import { NotificationEventsService } from '../../src/modules/notifications/notification-events.service.js';
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { TaskAssignedProcessor } from '../../src/modules/tasks/task-assigned.processor.js';
import { TaskBlockedProcessor } from '../../src/modules/tasks/task-blocked.processor.js';
import { TaskDeadlineRepository } from '../../src/modules/tasks/task-deadline.repository.js';
import { TaskDueSoonProcessor } from '../../src/modules/tasks/task-due-soon.processor.js';
import { TaskNotifierRepository } from '../../src/modules/tasks/task-notifier.repository.js';
import { TaskNotifierService } from '../../src/modules/tasks/task-notifier.service.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const ANN = DEFAULT_AUTHOR_ID;
const HOUR_MS = 60 * 60_000;

/** A worker: the three processors, and what they published. */
function worker() {
  const prisma = stand.prisma as unknown as PrismaService;
  const publish = vi.fn();
  const realtime = { publish } as unknown as RealtimePublisher;
  const access = stand.apps[0]!.get(AccessService);
  const repository = new NotificationsRepository(prisma);
  const notifier = new TaskNotifierService(
    new TaskNotifierRepository(prisma),
    access,
    new NotificationService(repository, new NotificationLevelRepository(prisma)),
    new NotificationEventsService(
      new NotificationCenterService(repository, access, realtime),
      repository,
      realtime,
    ),
  );
  const processors = {
    'task.assigned': new TaskAssignedProcessor(notifier),
    'task.blocked': new TaskBlockedProcessor(notifier),
    'task.due_soon': new TaskDueSoonProcessor(notifier),
  };
  return { publish, run: (type: TaskEventType, job: Job) => processors[type].process(job) };
}

type TaskEventType = 'task.assigned' | 'task.blocked' | 'task.due_soon';

/** The events of one type, oldest first, as the relay would hand them to a worker. */
async function jobs(type: TaskEventType): Promise<Job[]> {
  const rows = await stand.prisma.outbox.findMany({ where: { type }, orderBy: { id: 'asc' } });
  return rows.map(
    ({ id, payload }) =>
      ({ id, data: OUTBOX_EVENTS[type].payload.parse(payload) }) as unknown as Job,
  );
}

async function request(path: string, as: string, body?: object): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method: body === undefined ? 'GET' : 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, as),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function list(as: string) {
  const response = await request('/notifications', as);
  expect(response.status).toBe(200);
  return ListNotificationsResponse.parse(await response.json()).items;
}

async function unreadCount(as: string) {
  const response = await request('/notifications/unread-count', as);
  return NotificationUnreadCountResponse.parse(await response.json()).unreadCount;
}

/** Task WEB-1 of a project that Ann, Bob and Carol are in; nobody has it yet. */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const user = (name: string) =>
    stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name,
        email: `${name}-${unique}@users.invalid`,
        passwordHash: '!',
      },
      select: { id: true },
    });
  const bob = (await user('bob')).id;
  const carol = (await user('carol')).id;
  const members = {
    create: [ANN, bob, carol].map((userId) => ({ userId, role: 'MEMBER' as const })),
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members,
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members,
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const column = (category: string) =>
    project.boardColumns.find((one) => one.category === category)!.id;
  const task = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Ship it',
      authorId: ANN,
      columnId: column('TODO'),
      position: 'a0',
    },
  });
  /** A PATCH of the task as the api takes it, with the version it has now. */
  const patch = async (body: object, as = ANN) => {
    const { version } = await stand.prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    const path = `/workspaces/${workspace.slug}/projects/WEB/tasks/WEB-1`;
    const response = await request(path, as, { version, ...body });
    expect(response.status).toBe(200);
  };
  return { workspace, project, task, bob, carol, column, patch };
}

/** The scan that announces a near deadline (UL-309). */
async function scan() {
  const prisma = stand.prisma as unknown as PrismaService;
  const outbox = new OutboxService(new OutboxRepository(prisma));
  await new TaskDeadlineRepository(prisma, outbox).announceDueSoon(10);
}

/** One event of the type for Bob, made the way the product makes it. */
async function announced(type: TaskEventType) {
  const setup = await team();
  await setup.patch({ assigneeId: setup.bob });
  if (type === 'task.blocked') await setup.patch({ blockedReason: 'Waiting for the API' });
  if (type === 'task.due_soon') {
    await setup.patch({ dueAt: new Date(Date.now() + 23 * HOUR_MS).toISOString() });
    await scan();
  }
  const [job, ...more] = await jobs(type);
  expect(more).toEqual([]);
  return { ...setup, job: job! };
}

const types = ['task.assigned', 'task.blocked', 'task.due_soon'] as const;
const rowType = {
  'task.assigned': 'task_assigned',
  'task.blocked': 'task_blocked',
  'task.due_soon': 'task_due_soon',
};
const rows = () => stand.prisma.notification.findMany({ orderBy: { id: 'asc' } });

describe('a task event becomes a notification (UL-345)', () => {
  it.each(types)('%s: one row for its assignee, however often the event comes', async (type) => {
    const { workspace, project, task, bob, carol, job } = await announced(type);
    const { run, publish } = worker();

    // Two workers at once, then a late redelivery.
    const raced = await Promise.all([run(type, job), run(type, job)]);
    const late = await run(type, job);

    expect(raced.map(({ outcome }) => outcome).sort()).toEqual(['created', 'duplicate']);
    expect(late).toMatchObject({ outcome: 'duplicate' });
    const written = await rows();
    expect(written).toHaveLength(1);
    // Neither the title nor the reason is copied into the row.
    expect(JSON.stringify(written[0]?.payload)).not.toMatch(/Ship it|Waiting|WEB-1/);

    const items = await list(bob);
    expect(items).toMatchObject([
      {
        type: rowType[type],
        entityType: 'TASK',
        entityId: task.id,
        payload: { taskId: task.id, projectId: project.id },
        actor: type === 'task.due_soon' ? null : { id: ANN },
        message: null,
        task: {
          id: task.id,
          key: 'WEB-1',
          title: 'Ship it',
          projectKey: 'WEB',
          workspaceSlug: workspace.slug,
        },
      },
    ]);
    // Announced once, to Bob only, with the very item the list returns.
    expect(publish).toHaveBeenCalledExactlyOnceWith(`user:${bob}`, NOTIFICATION_NEW_EVENT, {
      notification: items[0],
    });
    expect(await list(carol)).toEqual([]);
    expect(await list(ANN)).toEqual([]);
  });

  it.each(types)('%s: nothing for a task that has moved on', async (type) => {
    const { task, carol, patch, job } = await announced(type);
    const { run, publish } = worker();

    await patch({ assigneeId: carol });
    await expect(run(type, job)).resolves.toMatchObject({ reason: 'not_assignee' });
    await stand.prisma.task.delete({ where: { id: task.id } });
    await expect(run(type, job)).resolves.toMatchObject({ reason: 'task_gone' });

    expect(await rows()).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(types)('%s: nothing for a person without access or an account', async (type) => {
    const { workspace, bob, job } = await announced(type);
    const { run } = worker();

    // Rows removed by hand: the api would also clear the assignee.
    await stand.prisma.projectMember.deleteMany({ where: { userId: bob } });
    await expect(run(type, job)).resolves.toMatchObject({ reason: 'no_access' });

    const [project] = await stand.prisma.project.findMany({ where: { workspaceId: workspace.id } });
    await stand.prisma.projectMember.create({
      data: { userId: bob, projectId: project!.id, role: 'MEMBER' },
    });
    await stand.prisma.user.update({ where: { id: bob }, data: { deactivatedAt: new Date() } });
    await expect(run(type, job)).resolves.toMatchObject({ reason: 'no_access' });

    expect(await rows()).toEqual([]);
  });

  it('tells nobody of a task they assigned to themselves', async () => {
    const { bob, patch } = await team();
    await patch({ assigneeId: bob }, bob);
    const [job] = await jobs('task.assigned');

    await expect(worker().run('task.assigned', job!)).resolves.toMatchObject({
      outcome: 'own_action',
    });
    expect(await rows()).toEqual([]);
  });

  it('tells A twice when the task goes from A to B and back', async () => {
    const { bob, carol, patch } = await team();
    const { run } = worker();
    for (const assigneeId of [bob, carol, bob]) {
      await patch({ assigneeId });
      await run('task.assigned', (await jobs('task.assigned')).at(-1)!);
    }

    expect((await rows()).map(({ userId }) => userId)).toEqual([bob, carol, bob]);
    expect((await list(bob))[0]?.payload).toMatchObject({ previousAssigneeId: carol });
  });

  it('skips a block that is over', async () => {
    const { patch, job } = await announced('task.blocked');
    await patch({ blockedReason: null });
    await expect(worker().run('task.blocked', job)).resolves.toMatchObject({
      reason: 'not_blocked',
    });
    expect(await rows()).toEqual([]);
  });

  it('skips a deadline that moved to another day, passed, or whose task is done', async () => {
    const { task, column, job } = await announced('task.due_soon');
    const { run } = worker();
    const { dueAt } = job.data as { dueAt: string };
    const set = (data: { dueAt?: Date; columnId?: string }) =>
      stand.prisma.task.update({ where: { id: task.id }, data });

    await set({ dueAt: new Date(Date.parse(dueAt) + 24 * HOUR_MS) });
    await expect(run('task.due_soon', job)).resolves.toMatchObject({ reason: 'deadline_changed' });

    const passed = new Date(Date.now() - HOUR_MS);
    await set({ dueAt: passed });
    const late = {
      id: job.id,
      data: { ...(job.data as object), dueAt: passed.toISOString() },
    } as unknown as Job;
    await expect(run('task.due_soon', late)).resolves.toMatchObject({ reason: 'overdue' });

    await set({ dueAt: new Date(dueAt), columnId: column('DONE') });
    await expect(run('task.due_soon', job)).resolves.toMatchObject({ reason: 'task_done' });
    expect(await rows()).toEqual([]);
  });

  it('tells of the current deadline when it moved within the same UTC day', async () => {
    const { bob, task, job } = await announced('task.due_soon');
    const { dueAt } = job.data as { dueAt: string };
    // The last moment of that day: still ahead, whatever the time the test runs at.
    const moved = new Date(`${dueAt.slice(0, 10)}T23:59:59.999Z`);
    await stand.prisma.task.update({ where: { id: task.id }, data: { dueAt: moved } });

    await expect(worker().run('task.due_soon', job)).resolves.toMatchObject({ outcome: 'created' });
    expect((await list(bob))[0]?.payload).toMatchObject({ dueAt: moved.toISOString() });
  });

  it('gives a new assignee of the same deadline a row of their own', async () => {
    const { bob, carol, patch, job } = await announced('task.due_soon');
    const { run } = worker();
    await run('task.due_soon', job);
    await patch({ assigneeId: carol });
    await scan();
    await run('task.due_soon', (await jobs('task.due_soon')).at(-1)!);

    const written = await rows();
    expect(written.map(({ userId }) => userId)).toEqual([bob, carol]);
    expect(new Set(written.map(({ dedupeKey }) => dedupeKey)).size).toBe(1);
  });
});

describe('a task row in the center (UL-345)', () => {
  const hidden = { entityType: 'TASK', payload: {}, actor: null, message: null, task: null };

  it('shows the title the task has now', async () => {
    const { bob, patch, job } = await announced('task.assigned');
    await worker().run('task.assigned', job);
    await patch({ title: 'Ship it twice' });
    expect((await list(bob))[0]?.task?.title).toBe('Ship it twice');
  });

  it('says nothing of a task its reader lost, and keeps the row and the count', async () => {
    const { bob, job } = await announced('task.assigned');
    await worker().run('task.assigned', job);

    await stand.prisma.projectMember.deleteMany({ where: { userId: bob } });

    const items = await list(bob);
    expect(items).toMatchObject([hidden]);
    expect(items[0]?.payload).toEqual({});
    expect(await unreadCount(bob)).toBe(1);
  });

  it('says nothing of a deleted task', async () => {
    const { task, bob, job } = await announced('task.blocked');
    await worker().run('task.blocked', job);
    await stand.prisma.task.delete({ where: { id: task.id } });
    expect(await list(bob)).toMatchObject([hidden]);
  });

  it('hides the task from a workspace admin outside the project', async () => {
    const { bob, job } = await announced('task.assigned');
    await worker().run('task.assigned', job);
    await stand.prisma.projectMember.deleteMany({ where: { userId: bob } });
    await stand.prisma.workspaceMember.updateMany({
      where: { userId: bob },
      data: { role: 'ADMIN' },
    });
    expect(await list(bob)).toMatchObject([hidden]);
  });
});
