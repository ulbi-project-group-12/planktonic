// UL-304: blocking a task with a reason. One field of the task PATCH: its `BLOCKED` events, the
// version lock, access, the board and list answers, and `task:updated` across two app instances.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import {
  BoardResponseSchema,
  ListTaskEventsResponseSchema,
  ListTasksResponseSchema,
  TASK_UPDATED_EVENT,
  TaskResponseSchema,
  TaskUpdatedEvent,
  TaskVersionConflictResponseSchema,
  WorkspaceSlug,
} from '@app/contracts';
import { TaskBlockedPayloadSchema } from '../../src/core/outbox/outbox-events.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { recordEvents, type EventRecorder } from './support/events.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

async function request(
  path: string,
  init: { method?: string; body?: unknown; as?: string } = {},
): Promise<Response> {
  return fetch(`${await apps[0]!.getUrl()}/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(apps[0]!, init.as),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/**
 * A workspace with project WEB and its task WEB-1: the seeded author and `member` are in the
 * project, `outsider` is only in the workspace, `admin` manages the workspace without being in
 * the project (sees the project, may not read or change its tasks).
 */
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
  const member = await user('member');
  const outsider = await user('outsider');
  const admin = await user('admin');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: outsider.id, role: WsRole.MEMBER },
          { userId: admin.id, role: WsRole.ADMIN },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: ProjectRole.MEMBER },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
      boardColumns: { create: [...BASE_BOARD_COLUMNS] },
    },
  });
  const base = `/workspaces/${workspace.slug}/projects/WEB`;
  const created = await request(`${base}/tasks`, { body: { title: 'Ship it' } });
  expect(created.status).toBe(201);
  const task = TaskResponseSchema.parse(await created.json());
  return { workspace, base, task, member, outsider, admin };
}

function patchTask(base: string, body: object, as?: string) {
  return request(`${base}/tasks/WEB-1`, { method: 'PATCH', body, as });
}

function blockedEvents() {
  return stand.prisma.taskEvent.findMany({ where: { kind: 'BLOCKED' }, orderBy: { id: 'asc' } });
}

async function listen(label: string, userId: string) {
  const client = await stand.connect(apps[1]!, label, { as: userId });
  return { client, updated: recordEvents(client, TASK_UPDATED_EVENT, TaskUpdatedEvent.parse) };
}

/** Nothing but `expected` came: a control event sent after the real ones arrives last. */
async function expectOnly(
  client: Socket,
  userId: string,
  updated: EventRecorder<TaskUpdatedEvent>,
  expected: TaskUpdatedEvent[],
) {
  const control: TaskUpdatedEvent = {
    workspaceSlug: WorkspaceSlug.parse('control'),
    task: { key: 'CTL-1', projectKey: 'CTL', title: `control ${client.id ?? ''}`, status: 'TODO' },
    version: 1,
  };
  apps[0]!.get(RealtimePublisher).publish(userRoom(userId), TASK_UPDATED_EVENT, control);
  await updated.waitForCount(expected.length + 1);
  expect(updated.events).toEqual([...expected, control]);
}

describe('blocking a task (UL-304)', () => {
  it('writes one BLOCKED event for blocking and one for unblocking, with author and time', async () => {
    const { base, task } = await team();
    expect(task.blockedReason).toBeNull();

    const blocked = await patchTask(base, { version: 1, blockedReason: '  Waiting for the API  ' });
    expect(blocked.status).toBe(200);
    expect(TaskResponseSchema.parse(await blocked.json())).toMatchObject({
      blockedReason: 'Waiting for the API',
      version: 2,
    });

    const board = BoardResponseSchema.parse(await (await request(`${base}/board`)).json());
    expect(board.columns.flatMap((column) => column.tasks)).toMatchObject([
      { key: 'WEB-1', blockedReason: 'Waiting for the API' },
    ]);
    const list = ListTasksResponseSchema.parse(await (await request(`${base}/tasks`)).json());
    expect(list[0]?.blockedReason).toBe('Waiting for the API');

    const unblocked = await patchTask(base, { version: 2, blockedReason: null });
    expect(unblocked.status).toBe(200);
    expect(TaskResponseSchema.parse(await unblocked.json())).toMatchObject({
      blockedReason: null,
      version: 3,
    });

    const events = await blockedEvents();
    expect(events).toMatchObject([
      { actorType: 'USER', actorId: DEFAULT_AUTHOR_ID, before: null, after: 'Waiting for the API' },
      { actorType: 'USER', actorId: DEFAULT_AUTHOR_ID, before: 'Waiting for the API', after: null },
    ]);
    expect(events.every((event) => event.createdAt instanceof Date)).toBe(true);

    const history = ListTaskEventsResponseSchema.parse(
      await (await request(`${base}/tasks/WEB-1/events`)).json(),
    );
    expect(history.events).toMatchObject([
      { kind: 'BLOCKED', before: 'Waiting for the API', after: null },
      { kind: 'BLOCKED', before: null, after: 'Waiting for the API' },
    ]);
  });

  it('writes nothing for the same reason again, a stale version or an invalid reason', async () => {
    const { base } = await team();
    expect((await patchTask(base, { version: 1, blockedReason: 'API' })).status).toBe(200);

    const same = await patchTask(base, { version: 2, blockedReason: 'API' });
    expect(TaskResponseSchema.parse(await same.json()).version).toBe(2);

    const stale = await patchTask(base, { version: 1, blockedReason: 'Design' });
    expect(stale.status).toBe(409);
    expect(TaskVersionConflictResponseSchema.parse(await stale.json()).task).toMatchObject({
      blockedReason: 'API',
      version: 2,
    });

    for (const blockedReason of ['   ', 'a'.repeat(501)]) {
      expect((await patchTask(base, { version: 2, blockedReason })).status).toBe(400);
    }

    await expect(blockedEvents()).resolves.toHaveLength(1);
    await expect(stand.prisma.task.findFirstOrThrow()).resolves.toMatchObject({
      blockedReason: 'API',
      version: 2,
    });
  });

  it('refuses whoever may not change the task', async () => {
    const { base, admin, outsider } = await team();
    const body = { version: 1, blockedReason: 'API' };

    expect((await patchTask(base, body, admin.id)).status).toBe(403);
    expect((await patchTask(base, body, outsider.id)).status).toBe(404);

    await expect(blockedEvents()).resolves.toHaveLength(0);
  });

  it('tells the project readers on the other instance, and nobody outside the project', async () => {
    const { workspace, base, member, outsider } = await team();
    const reader = await listen('member', member.id);
    const outside = await listen('outsider', outsider.id);

    expect((await patchTask(base, { version: 1, blockedReason: 'API' })).status).toBe(200);
    expect((await patchTask(base, { version: 2, blockedReason: null })).status).toBe(200);

    const expected = [2, 3].map((version) => ({
      workspaceSlug: WorkspaceSlug.parse(workspace.slug),
      task: { key: 'WEB-1', projectKey: 'WEB', title: 'Ship it', status: 'TODO' as const },
      version,
    }));
    await expectOnly(reader.client, member.id, reader.updated, expected);
    await expectOnly(outside.client, outsider.id, outside.updated, []);
  });
});

describe('the task.blocked outbox event (UL-305)', () => {
  const rows = () =>
    stand.prisma.outbox.findMany({ where: { type: 'task.blocked' }, orderBy: { id: 'asc' } });
  const payloads = async () =>
    (await rows()).map((row) => TaskBlockedPayloadSchema.parse(row.payload));

  /** WEB-1 assigned to `member` by the seeded author: its version is 2. */
  async function assigned() {
    const setup = await team();
    const res = await patchTask(setup.base, { version: 1, assigneeId: setup.member.id });
    expect(res.status).toBe(200);
    return setup;
  }

  it('writes one event for the assignee when somebody else blocks the task', async () => {
    const { workspace, base, task, member } = await assigned();
    await expect(rows()).resolves.toHaveLength(0);

    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(200);

    const stored = await stand.prisma.task.findFirstOrThrow({ select: { projectId: true } });
    const author = await stand.prisma.user.findUniqueOrThrow({
      where: { id: DEFAULT_AUTHOR_ID },
      select: { id: true, name: true },
    });
    // The exact payload: the blocking reason is not in it.
    expect((await rows()).map((row) => row.payload)).toEqual([
      {
        dedupeKey: `task.blocked:${task.id}:3`,
        task: { id: task.id, key: 'WEB-1', title: 'Ship it', version: 3 },
        project: { id: stored.projectId, key: 'WEB' },
        workspaceId: workspace.id,
        assignee: { id: member.id, name: 'member' },
        blockedBy: author,
        blockedAt: expect.any(String) as string,
      },
    ]);
  });

  it('writes nothing for the same request again', async () => {
    const { base } = await assigned();
    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(200);

    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(409);
    expect((await patchTask(base, { version: 3, blockedReason: 'API' })).status).toBe(200);

    await expect(rows()).resolves.toHaveLength(1);
  });

  it('writes nothing for a new reason of a blocked task or for unblocking', async () => {
    const { base } = await assigned();
    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(200);

    expect((await patchTask(base, { version: 3, blockedReason: 'Design' })).status).toBe(200);
    expect((await patchTask(base, { version: 4, blockedReason: null })).status).toBe(200);

    await expect(rows()).resolves.toHaveLength(1);
  });

  it('writes a second event with another key when the task is blocked again', async () => {
    const { base, task } = await assigned();
    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(200);
    expect((await patchTask(base, { version: 3, blockedReason: null })).status).toBe(200);
    expect((await patchTask(base, { version: 4, blockedReason: 'API' })).status).toBe(200);

    expect((await payloads()).map((payload) => payload.dedupeKey)).toEqual([
      `task.blocked:${task.id}:3`,
      `task.blocked:${task.id}:5`,
    ]);
  });

  it('writes nothing when the assignee blocks their own task', async () => {
    const { base, member } = await assigned();

    const res = await patchTask(base, { version: 2, blockedReason: 'API' }, member.id);
    expect(res.status).toBe(200);

    await expect(rows()).resolves.toHaveLength(0);
  });

  it('writes nothing for a task without an assignee', async () => {
    const { base } = await team();

    expect((await patchTask(base, { version: 1, blockedReason: 'API' })).status).toBe(200);

    await expect(rows()).resolves.toHaveLength(0);
  });

  it('writes both events when one PATCH assigns and blocks', async () => {
    const { base, task, member } = await team();

    const res = await patchTask(base, { version: 1, assigneeId: member.id, blockedReason: 'API' });
    expect(res.status).toBe(200);

    await expect(payloads()).resolves.toMatchObject([
      { dedupeKey: `task.blocked:${task.id}:2`, assignee: { id: member.id } },
    ]);
    await expect(stand.prisma.outbox.count({ where: { type: 'task.assigned' } })).resolves.toBe(1);
  });

  it('rolls the event back with the change', async () => {
    const { base } = await assigned();
    const outbox = apps[0]!.get(OutboxService);
    const add = outbox.add.bind(outbox);
    // The row is written, then the transaction fails: a row written outside it would stay.
    const failing = vi.spyOn(outbox, 'add').mockImplementationOnce(async (...args) => {
      await add(...args);
      throw new Error('failed after the outbox write');
    });

    expect((await patchTask(base, { version: 2, blockedReason: 'API' })).status).toBe(500);
    failing.mockRestore();

    await expect(rows()).resolves.toHaveLength(0);
    await expect(stand.prisma.task.findFirstOrThrow()).resolves.toMatchObject({
      blockedReason: null,
      version: 2,
    });
  });

  it('writes one event when two requests block the task at once', async () => {
    const { base } = await assigned();

    const answers = await Promise.all(
      ['API', 'Design'].map((blockedReason) => patchTask(base, { version: 2, blockedReason })),
    );

    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    await expect(rows()).resolves.toHaveLength(1);
  });
});
