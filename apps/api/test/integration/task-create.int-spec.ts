import { randomUUID } from 'node:crypto';
import { type CreateTaskRequest, TaskResponseSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { TaskAssignedPayloadSchema } from '../../src/core/outbox/outbox-events.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

/** Two projects, WEB and OPS, of the author and Bob. */
async function setup() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const bob = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Bob',
      email: `bob-${unique}@users.invalid`,
      passwordHash: '!',
    },
  });
  const members = {
    create: [DEFAULT_AUTHOR_ID, bob.id].map((userId) => ({ userId, role: 'MEMBER' as const })),
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members,
      projects: {
        create: ['WEB', 'OPS'].map((key) => ({
          key,
          name: key,
          members,
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        })),
      },
    },
    include: { projects: { select: { id: true, key: true } } },
  });
  const project = workspace.projects.find(({ key }) => key === 'WEB')!;
  const input = { title: 'Fix login', clientRequestId: randomUUID() };
  const send = async (
    method: string,
    path: string,
    { userId = DEFAULT_AUTHOR_ID, body }: { userId?: string; body?: object } = {},
  ) => {
    const app = stand.apps[0]!;
    const response = await fetch(`${await app.getUrl()}/api/workspaces/${slug}${path}`, {
      method,
      headers: {
        authorization: await authorization(app, userId),
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  const create = (
    change: Partial<CreateTaskRequest> = {},
    { userId, key = 'WEB' }: { userId?: string; key?: string } = {},
  ) => send('POST', `/projects/${key}/tasks`, { userId, body: { ...input, ...change } });
  const created = async (...args: Parameters<typeof create>) => {
    const answer = await create(...args);
    expect(answer.status).toBe(201);
    return TaskResponseSchema.parse(answer.body);
  };
  /** A message in a private channel the author reads. */
  const addMessage = async () => {
    const channel = await stand.prisma.channel.create({
      data: {
        type: 'PRIVATE',
        workspaceId: workspace.id,
        projectId: project.id,
        createdById: bob.id,
        name: `chan-${unique}`,
        members: { create: [{ userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' }] },
      },
    });
    return stand.prisma.message.create({
      data: {
        channelId: channel.id,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        body: 'login is broken',
        bodyText: 'login is broken',
        seq: 1,
      },
    });
  };
  return { workspace, project, bob, input, send, create, created, addMessage };
}

const refused = (taskKey: string | null) => ({
  status: 409,
  body: expect.objectContaining({ code: 'task.client_request_id_reused', taskKey }) as unknown,
});
const countTasks = () => stand.prisma.task.count();
const assignedRows = () => stand.prisma.outbox.findMany({ where: { type: 'task.assigned' } });
const takenNumbers = async (id: string) =>
  (await stand.prisma.project.findUniqueOrThrow({ where: { id } })).taskSeq;

describe('creating a task again after a lost answer (UL-1022)', () => {
  it('returns the first task as it is now and spends no number', async () => {
    const { project, input, send, created } = await setup();
    const first = await created();
    const edited = await send('PATCH', `/projects/WEB/tasks/${first.key}`, {
      body: { version: 1, title: 'Fix sign-in' },
    });
    expect(edited.status).toBe(200);

    const again = await created({ clientRequestId: input.clientRequestId.toUpperCase() });
    expect(again).toMatchObject({ id: first.id, title: 'Fix sign-in', version: 2 });
    expect(await countTasks()).toBe(1);
    expect(await takenNumbers(project.id)).toBe(1);
    expect((await created({ clientRequestId: randomUUID() })).number).toBe(2);
  });

  it('creates one task for simultaneous requests and answers all with it', async () => {
    const { project, bob, created } = await setup();
    // Several rounds: which request finds the row and which breaks the unique index is a race.
    for (let round = 1; round <= 5; round += 1) {
      const change = { clientRequestId: randomUUID(), assigneeId: bob.id };
      const tasks = await Promise.all(Array.from({ length: 4 }, () => created(change)));
      expect(new Set(tasks.map(({ id }) => id)).size).toBe(1);
      expect(tasks[0]?.number).toBe(round);
      expect(await countTasks()).toBe(round);
      expect(await takenNumbers(project.id)).toBe(round);
      expect(await stand.prisma.taskEvent.count()).toBe(round);
      expect(await assignedRows()).toHaveLength(round);
    }
  });

  it('waits for a copy that is being stored and returns its task', async () => {
    const { project, input, create, created } = await setup();
    // The hash of the same request, as the api stores it.
    await created();
    const { clientRequestHash } = await stand.prisma.task.findFirstOrThrow();
    await stand.prisma.task.deleteMany();
    const done = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'DONE' },
    });

    const countWaiting = async () => {
      const rows = await stand.prisma.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%INSERT INTO%tasks%'
      `;
      return Number(rows[0]?.count);
    };
    // The other copy has inserted and not committed: the lookup misses it, the index does not.
    const { id, answer } = await stand.prisma.$transaction(
      async (tx) => {
        const row = await tx.task.create({
          data: {
            projectId: project.id,
            number: 100,
            title: input.title,
            authorId: DEFAULT_AUTHOR_ID,
            columnId: done.id,
            position: 'a0',
            clientRequestId: input.clientRequestId,
            clientRequestHash,
          },
        });
        const pending = create();
        await expect.poll(countWaiting, { timeout: 4_000 }).toBe(1);
        // Wrapped: a returned promise would be awaited before the commit it waits for.
        return { id: row.id, answer: { pending } };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await answer.pending).toMatchObject({ status: 201, body: { id } });
    expect(await countTasks()).toBe(1);
    // The number of the request that lost went back with its transaction.
    expect(await takenNumbers(project.id)).toBe(1);
  });

  it('refuses the key with other content, names the task and creates nothing', async () => {
    const { bob, create, created, addMessage } = await setup();
    const { key } = await created();
    const message = await addMessage();
    for (const change of [
      { title: 'Fix logout' },
      { description: 'Steps' },
      { assigneeId: bob.id },
      { sourceMessageId: message.id },
      // Also when the new content could not be created at all.
      { assigneeId: randomUUID() },
    ]) {
      expect(await create(change)).toEqual(refused(key));
    }
    expect(await create({}, { key: 'OPS' })).toEqual(refused(key));
    expect(await countTasks()).toBe(1);
  });

  it('returns the task after its source message was deleted, or its channel was closed', async () => {
    const { created, addMessage } = await setup();
    const message = await addMessage();
    const first = await created({ sourceMessageId: message.id });
    expect(first.sourceMessage?.preview).toBe('login is broken');

    await stand.prisma.channelMember.deleteMany({ where: { channelId: message.channelId } });
    const closed = await created({ sourceMessageId: message.id });
    expect(closed).toMatchObject({
      id: first.id,
      sourceMessage: {
        messageId: null,
        channelId: null,
        authorName: null,
        preview: null,
        channelReadable: false,
      },
      thread: { readable: false },
    });

    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });
    // Nor does the closed channel tell of the deletion (UL-884).
    const deleted = await created({ sourceMessageId: message.id });
    expect(deleted).toMatchObject({ id: first.id, sourceMessage: closed.sourceMessage });
    expect(await countTasks()).toBe(1);
  });

  it('returns the task without the assignee who has left since, and tells nobody again', async () => {
    const { bob, send, created } = await setup();
    const first = await created({ assigneeId: bob.id });
    expect((await send('POST', '/projects/WEB/leave', { userId: bob.id })).status).toBe(204);

    const again = await created({ assigneeId: bob.id });
    expect(again).toMatchObject({ id: first.id, assignee: null });
    expect(await assignedRows()).toHaveLength(1);
    expect(await countTasks()).toBe(1);
  });

  it('gives nothing of the task to an author who has lost the project or the workspace', async () => {
    const { workspace, project, create, created } = await setup();
    const { key } = await created();
    const where = { userId: DEFAULT_AUTHOR_ID };
    await stand.prisma.projectMember.deleteMany({ where: { ...where, projectId: project.id } });
    expect(await create()).toEqual(refused(null));
    // From a project they are still in.
    expect(await create({}, { key: 'OPS' })).toEqual(refused(null));

    await stand.prisma.workspaceMember.deleteMany({
      where: { ...where, workspaceId: workspace.id },
    });
    const { status, body } = await create();
    expect(status).toBe(404);
    expect(body).toMatchObject({ code: 'project.not_found' });
    expect(JSON.stringify(body)).not.toContain(key);
  });

  it('keeps the keys of two authors apart', async () => {
    const { bob, created } = await setup();
    const mine = await created();
    const theirs = await created({}, { userId: bob.id });
    expect(theirs.id).not.toBe(mine.id);
    expect(theirs.author.id).toBe(bob.id);
  });

  it.each([undefined, null])('creates a new task each time without a key (%s)', async (absent) => {
    const { created } = await setup();
    await created({ clientRequestId: absent });
    await created({ clientRequestId: absent });
    expect(await countTasks()).toBe(2);
  });

  it('refuses a key or an assignee that is not a uuid', async () => {
    const { create } = await setup();
    expect((await create({ clientRequestId: 'again' })).status).toBe(400);
    expect((await create({ assigneeId: 'bob' })).status).toBe(400);
  });
});

describe('creating a task with an assignee (UL-1022)', () => {
  it('assigns the person, records it and writes one outbox event', async () => {
    const { workspace, project, bob, send, created } = await setup();
    const task = await created({ assigneeId: bob.id.toUpperCase() });
    expect(task).toMatchObject({ assignee: { id: bob.id, name: 'Bob' }, version: 1 });
    expect((await send('GET', '/my-tasks', { userId: bob.id })).body).toMatchObject([
      { key: task.key },
    ]);

    expect(await stand.prisma.taskEvent.findMany()).toMatchObject([
      {
        taskId: task.id,
        actorId: DEFAULT_AUTHOR_ID,
        kind: 'ASSIGNEE',
        before: null,
        after: { id: bob.id, name: 'Bob' },
      },
    ]);
    const rows = await assignedRows();
    expect(rows).toHaveLength(1);
    expect(TaskAssignedPayloadSchema.parse(rows[0]?.payload)).toMatchObject({
      dedupeKey: `task.assigned:${task.id}:1`,
      task: { id: task.id, key: task.key, title: 'Fix login', version: 1 },
      project: { id: project.id, key: 'WEB' },
      workspaceId: workspace.id,
      assignee: { id: bob.id, name: 'Bob' },
      previousAssignee: null,
      assignedBy: { id: DEFAULT_AUTHOR_ID },
    });
  });

  it('refuses a person who may not do the task, and spends no number', async () => {
    const { project, bob, create } = await setup();
    await stand.prisma.projectMember.deleteMany({
      where: { projectId: project.id, userId: bob.id },
    });
    for (const assigneeId of [bob.id, randomUUID()]) {
      expect(await create({ assigneeId })).toMatchObject({
        status: 400,
        body: { code: 'task.assignee_not_member' },
      });
    }
    expect(await countTasks()).toBe(0);
    expect(await takenNumbers(project.id)).toBe(0);
    expect(await assignedRows()).toEqual([]);
  });

  it('settles when two people assign new tasks to each other while tasks move into To do', async () => {
    const { project, bob, send, created } = await setup();
    const column = (category: 'TODO' | 'DONE') =>
      stand.prisma.boardColumn.findFirstOrThrow({ where: { projectId: project.id, category } });
    const [todo, done] = [await column('TODO'), await column('DONE')];
    const moving = await created({ clientRequestId: null });
    let version = moving.version;
    for (let round = 0; round < 5; round += 1) {
      const columnId = round % 2 === 0 ? done.id : todo.id;
      const [toBob, toAuthor, moved] = await Promise.all([
        created({ clientRequestId: randomUUID(), assigneeId: bob.id }),
        created(
          { clientRequestId: randomUUID(), assigneeId: DEFAULT_AUTHOR_ID },
          { userId: bob.id },
        ),
        send('PATCH', `/projects/WEB/tasks/${moving.key}`, { body: { version, columnId } }),
      ]);
      expect([toBob.assignee?.id, toAuthor.assignee?.id]).toEqual([bob.id, DEFAULT_AUTHOR_ID]);
      expect(moved.status).toBe(200);
      version += 1;
    }
    expect(await takenNumbers(project.id)).toBe(11);
  });
});
