import { randomUUID } from 'node:crypto';
import {
  ListBoardColumnsResponseSchema,
  ListTasksResponseSchema,
  TaskResponseSchema,
  TaskVersionConflictResponseSchema,
  ValidationErrorResponse,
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
    include: { projects: { select: { id: true, key: true } } },
  });
  return { workspace, project: workspace.projects[0]! };
}

async function createTask(slug: string, title: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title, description: `Details of ${title}` }),
  });
}

async function listTasks(slug: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

async function getTask(slug: string, taskKey: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

async function patchTask(
  slug: string,
  taskKey: string,
  body: unknown,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/${taskKey}`, {
    method: 'PATCH',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function createUser(name: string, email: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email, passwordHash: '!' },
  });
}

async function addChannelMessage({
  workspaceId,
  projectId,
  type,
  authorId,
  memberIds,
  body,
}: {
  workspaceId: string;
  projectId?: string;
  type: 'PUBLIC' | 'PRIVATE';
  authorId: string;
  memberIds: string[];
  body: string;
}) {
  const channel = await stand.prisma.channel.create({
    data: {
      type,
      workspaceId,
      projectId,
      createdById: authorId,
      name: `chan-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      members: { create: memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
  const message = await stand.prisma.message.create({
    data: {
      channelId: channel.id,
      authorId,
      clientMsgId: randomUUID(),
      body,
      bodyText: body,
      seq: 1,
    },
  });
  return { channel, message };
}

async function createTaskFrom(
  slug: string,
  title: string,
  sourceMessageId: string,
  userId = DEFAULT_AUTHOR_ID,
) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title, description: 'details', sourceMessageId }),
  });
}

describe('project tasks', () => {
  it('creates a task in TODO and lists it with its project-local key and author', async () => {
    const { workspace } = await fixture();
    const response = await createTask(workspace.slug, '  First task  ');
    expect(response.status).toBe(201);
    const task = TaskResponseSchema.parse(await response.json());
    expect(task).toMatchObject({
      key: 'WEB-1',
      number: 1,
      title: 'First task',
      description: 'Details of   First task',
      status: 'TODO',
      author: { id: DEFAULT_AUTHOR_ID, name: 'test-user' },
      version: 1,
    });

    const list = await listTasks(workspace.slug);
    expect(list.status).toBe(200);
    expect(ListTasksResponseSchema.parse(await list.json())).toEqual([task]);
  });

  it('hands out unique gapless numbers to twenty parallel creators', async () => {
    const { workspace } = await fixture();
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        createTask(workspace.slug, `Task ${String(index + 1)}`),
      ),
    );
    expect(responses.map(({ status }) => status)).toEqual(Array.from({ length: 20 }, () => 201));
    const tasks = responses.map((response) => response.json());
    const keys = (await Promise.all(tasks)).map((body) => TaskResponseSchema.parse(body).number);
    expect(keys.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await stand.prisma.task.count()).toBe(20);
    expect(await stand.prisma.project.findFirstOrThrow()).toMatchObject({ taskSeq: 20 });
  });

  it('does not spend a number on validation failure or a forbidden attempt', async () => {
    const { workspace } = await fixture();
    const outsider = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Outsider',
        email: 'task-outsider@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: outsider.id, role: 'MEMBER' },
    });

    const invalid = await createTask(workspace.slug, '   ');
    expect(invalid.status).toBe(400);
    const forbidden = await createTask(workspace.slug, 'Forbidden task', outsider.id);
    expect(forbidden.status).toBe(404);

    const response = await createTask(workspace.slug, 'Valid task');
    expect(response.status).toBe(201);
    expect(TaskResponseSchema.parse(await response.json()).key).toBe('WEB-1');
  });

  it('hides tasks from a workspace member outside the project and forbids a visible non-member', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Existing task');
    const app = stand.apps[0]!;

    const member = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Workspace member',
        email: 'task-member@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    expect((await listTasks(workspace.slug, member.id)).status).toBe(404);

    const admin = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Workspace admin',
        email: 'task-admin@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    const list = await listTasks(workspace.slug, admin.id);
    expect(list.status).toBe(403);
    const create = await fetch(
      `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/WEB/tasks`,
      {
        method: 'POST',
        headers: {
          authorization: await authorization(app, admin.id),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Admin task' }),
      },
    );
    expect(create.status).toBe(403);
    expect(await stand.prisma.project.findFirstOrThrow()).toMatchObject({ taskSeq: 1 });
  });

  it('defaults an omitted description to the empty string', async () => {
    const { workspace } = await fixture();
    const app = stand.apps[0]!;
    const response = await fetch(
      `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/WEB/tasks`,
      {
        method: 'POST',
        headers: {
          authorization: await authorization(app, DEFAULT_AUTHOR_ID),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Task without details' }),
      },
    );
    expect(response.status).toBe(201);
    expect(TaskResponseSchema.parse(await response.json()).description).toBe('');
  });

  it('lets a project member read and create', async () => {
    const { workspace } = await fixture();
    expect((await listTasks(workspace.slug)).status).toBe(200);
    expect((await createTask(workspace.slug, 'Member task')).status).toBe(201);
  });

  it('hides a project from a user outside its workspace, for listing and creating', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Private task');
    const stranger = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Stranger',
        email: 'task-stranger@users.invalid',
        passwordHash: '!',
      },
    });

    expect((await listTasks(workspace.slug, stranger.id)).status).toBe(404);
    expect((await createTask(workspace.slug, 'Intruder task', stranger.id)).status).toBe(404);
    expect(await stand.prisma.task.count()).toBe(1);
    expect(await stand.prisma.project.findFirstOrThrow()).toMatchObject({ taskSeq: 1 });
  });

  it('numbers and lists tasks per project when two workspaces share a project key', async () => {
    const first = await fixture();
    const second = await fixture();

    await createTask(first.workspace.slug, 'First workspace task');
    await createTask(first.workspace.slug, 'Another first workspace task');
    const response = await createTask(second.workspace.slug, 'Second workspace task');
    expect(TaskResponseSchema.parse(await response.json()).key).toBe('WEB-1');

    const firstList = ListTasksResponseSchema.parse(
      await (await listTasks(first.workspace.slug)).json(),
    );
    const secondList = ListTasksResponseSchema.parse(
      await (await listTasks(second.workspace.slug)).json(),
    );
    expect(firstList.map(({ key, title }) => [key, title])).toEqual([
      ['WEB-1', 'First workspace task'],
      ['WEB-2', 'Another first workspace task'],
    ]);
    expect(secondList.map(({ key, title }) => [key, title])).toEqual([
      ['WEB-1', 'Second workspace task'],
    ]);
  });

  it('restores the missing base columns of a project written without them', async () => {
    const { workspace, project } = await fixture();
    await stand.prisma.boardColumn.deleteMany({
      where: { projectId: project.id, category: { in: ['TODO', 'DONE'] } },
    });

    const responses = await Promise.all([
      createTask(workspace.slug, 'First after restore'),
      createTask(workspace.slug, 'Second after restore'),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([201, 201]);
    const tasks = await Promise.all(
      responses.map(async (response) => TaskResponseSchema.parse(await response.json())),
    );
    expect(tasks.map(({ status }) => status)).toEqual(['TODO', 'TODO']);

    const columns = await stand.prisma.boardColumn.findMany({
      where: { projectId: project.id },
      select: { category: true },
    });
    expect(columns.map(({ category }) => category).sort()).toEqual(
      BASE_BOARD_COLUMNS.map(({ category }) => category).sort(),
    );
    expect(
      new Set(
        (await stand.prisma.task.findMany({ select: { columnId: true } })).map(
          ({ columnId }) => columnId,
        ),
      ).size,
    ).toBe(1);
  });
});

describe('GET …/tasks/:taskKey (UL-276)', () => {
  it('reads a task by its project key with every field of the card', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Card task');

    const response = await getTask(workspace.slug, 'WEB-1');
    expect(response.status).toBe(200);
    const task = TaskResponseSchema.parse(await response.json());
    expect(task).toMatchObject({
      key: 'WEB-1',
      number: 1,
      title: 'Card task',
      status: 'TODO',
      author: { id: DEFAULT_AUTHOR_ID, name: 'test-user' },
      version: 1,
    });
    // The card shows the creation date, so the contract carries it (UL-276).
    expect(Date.parse(task.createdAt)).not.toBeNaN();
  });

  it('answers 404 for a number nobody took and for a foreign project key', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Existing task');

    expect((await getTask(workspace.slug, 'WEB-2')).status).toBe(404);
    // A number outside Postgres int4 cannot belong to any task, so it is the same missing task
    // rather than a Prisma validation error.
    expect((await getTask(workspace.slug, 'WEB-2147483648')).status).toBe(404);
    // PL-12 is a well-formed key, but no task of project WEB carries it — even while WEB-12
    // exists, the composite key is the address, not the bare number.
    expect((await getTask(workspace.slug, 'PL-1')).status).toBe(404);
  });

  it('reads a task only through the workspace that owns it when two workspaces share a key', async () => {
    const first = await fixture();
    const second = await fixture();
    await createTask(first.workspace.slug, 'First workspace task');
    await createTask(first.workspace.slug, 'Second first-workspace task');
    await createTask(second.workspace.slug, 'Second workspace task');

    // WEB-2 exists only in the first workspace: the second workspace's WEB project has no such
    // number, so the same key under the other slug is missing rather than the foreign task.
    const missing = await getTask(second.workspace.slug, 'WEB-2');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'task.not_found' });

    const own = TaskResponseSchema.parse(
      await (await getTask(second.workspace.slug, 'WEB-1')).json(),
    );
    expect(own.title).toBe('Second workspace task');
  });

  it('gives an outsider the same answer for an existing and a missing task number', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Existing task');

    const member = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Member',
        email: `taskenum-m-${randomUUID()}@users.invalid`,
        passwordHash: '!',
      },
    });
    const admin = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Admin',
        email: `taskenum-a-${randomUUID()}@users.invalid`,
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.createMany({
      data: [
        { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
        { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
      ],
    });

    // The access checks run before the lookup, so neither status nor body tells WEB-1 (exists)
    // from WEB-999 (does not): no task-number enumeration through 403/404 differences.
    for (const [userId, status] of [
      [member.id, 404],
      [admin.id, 403],
    ] as const) {
      const existing = await getTask(workspace.slug, 'WEB-1', userId);
      const absent = await getTask(workspace.slug, 'WEB-999', userId);
      expect([existing.status, absent.status]).toEqual([status, status]);
      expect(await existing.json()).toEqual(await absent.json());
    }
  });

  it('answers 400 for a malformed task key', async () => {
    const { workspace } = await fixture();
    expect((await getTask(workspace.slug, 'web-1')).status).toBe(400);
    expect((await getTask(workspace.slug, 'WEB-0')).status).toBe(400);
    expect((await getTask(workspace.slug, 'WEB-01')).status).toBe(400);
    expect((await getTask(workspace.slug, 'WEB-1%20')).status).toBe(400);
  });

  it('decodes a percent-encoded task key before validating it', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Encoded task');
    // `%2D` is `-`: the router decodes path params, so this is the canonical WEB-1.
    const response = await getTask(workspace.slug, 'WEB%2D1');
    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json()).key).toBe('WEB-1');
  });

  it('answers 403 to a workspace admin outside the project and 404 to a workspace member', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Restricted task');

    const member = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Member',
        email: 'taskget-member@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    expect((await getTask(workspace.slug, 'WEB-1', member.id)).status).toBe(404);

    // A workspace admin sees the project itself, so the missing project membership is a
    // visible-resource 403, not a hidden 404 — the same answer the task list gives (UL-275).
    const admin = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Admin',
        email: 'taskget-admin@users.invalid',
        passwordHash: '!',
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    expect((await getTask(workspace.slug, 'WEB-1', admin.id)).status).toBe(403);
  });

  it('answers 404 to a user outside the workspace and 401 without authentication', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Hidden task');
    const stranger = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Stranger',
        email: 'taskget-stranger@users.invalid',
        passwordHash: '!',
      },
    });
    expect((await getTask(workspace.slug, 'WEB-1', stranger.id)).status).toBe(404);

    const app = stand.apps[0]!;
    const anonymous = await fetch(
      `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/WEB/tasks/WEB-1`,
    );
    expect(anonymous.status).toBe(401);
  });
});

describe('tasks from messages (UL-283)', () => {
  /** A well-formed uuidv7 that no row has: validation must pass, so the answer is the access 403. */
  const UNKNOWN_MESSAGE_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';

  it('creates a task from a message and resolves the source block in the card', async () => {
    const { workspace, project } = await fixture();
    const longBody = `Line one of the report.
${'x'.repeat(300)}`;
    const { channel, message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: longBody,
    });

    const created = await createTaskFrom(workspace.slug, 'Bug from chat', message.id);
    expect(created.status).toBe(201);
    const task = TaskResponseSchema.parse(await created.json());
    // The create answer already carries the source block, the same one the card GET resolves.
    expect(task.sourceMessage).toEqual({
      messageId: message.id,
      channelId: channel.id,
      authorName: 'test-user',
      preview: longBody.slice(0, 200),
      deleted: false,
      channelReadable: true,
    });

    const card = await getTask(workspace.slug, task.key);
    expect(card.status).toBe(200);
    expect(TaskResponseSchema.parse(await card.json()).sourceMessage).toEqual(task.sourceMessage);
  });

  it('forbids creating from a message in a channel the creator cannot read', async () => {
    const { workspace, project } = await fixture();
    const insider = await createUser('Channel insider', 'ul283-insider@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: insider.id, role: 'MEMBER' },
    });
    // A private channel of the project the task creator (DEFAULT_AUTHOR) is not a member of.
    const { message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PRIVATE',
      authorId: insider.id,
      memberIds: [insider.id],
      body: 'secret discussion',
    });

    const response = await createTaskFrom(workspace.slug, 'Stolen secret', message.id);
    expect(response.status).toBe(403);
    expect((await response.json()) as { code?: string }).toMatchObject({
      code: 'task.source_message_forbidden',
    });
    expect(await stand.prisma.task.count()).toBe(0);
  });

  it('forbids creating from a message of another workspace the creator can read', async () => {
    const first = await fixture();
    const second = await fixture();
    // The author is a member of both workspaces, so `channel.read` passes: only the tenant
    // boundary itself makes this source invalid — the task must never link across workspaces.
    // The channel is bound to the project of its workspace: a PUBLIC channel without one is
    // unreadable by itself, and the 403 would come from `channel.read` instead of the tenant
    // boundary this test pins.
    const { message } = await addChannelMessage({
      workspaceId: first.workspace.id,
      projectId: first.project.id,
      type: 'PUBLIC',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: 'a note of the first workspace',
    });

    const response = await createTaskFrom(second.workspace.slug, 'Tenant hop', message.id);
    expect(response.status).toBe(403);
    expect((await response.json()) as { code?: string }).toMatchObject({
      code: 'task.source_message_forbidden',
    });
    expect(await stand.prisma.task.count()).toBe(0);

    // The control: the same author takes the same message as a source in its own workspace, so
    // every gate except the tenant boundary passes and the 403 above can only come from it.
    expect((await createTaskFrom(first.workspace.slug, 'Home task', message.id)).status).toBe(201);
  });

  it('answers the same 403 for an unknown source message id', async () => {
    const { workspace } = await fixture();
    const response = await createTaskFrom(workspace.slug, 'Ghost task', UNKNOWN_MESSAGE_ID);
    expect(response.status).toBe(403);
    expect((await response.json()) as { code?: string }).toMatchObject({
      code: 'task.source_message_forbidden',
    });
  });

  it('forbids creating from an already deleted message', async () => {
    const { workspace, project } = await fixture();
    const { message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: 'soon deleted',
    });
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    expect((await createTaskFrom(workspace.slug, 'Late task', message.id)).status).toBe(403);
  });

  it('shows a tombstone when the source message was deleted after the task was created', async () => {
    const { workspace, project } = await fixture();
    const { channel, message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: 'the original report',
    });
    const created = await createTaskFrom(workspace.slug, 'Task with tombstone', message.id);
    const task = TaskResponseSchema.parse(await created.json());

    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const card = await getTask(workspace.slug, task.key);
    expect(card.status).toBe(200);
    expect(TaskResponseSchema.parse(await card.json()).sourceMessage).toEqual({
      messageId: message.id,
      channelId: channel.id,
      authorName: null,
      preview: null,
      deleted: true,
      channelReadable: true,
    });
  });

  it('reports a deleted source in an unreadable channel as not channelReadable', async () => {
    const { workspace, project } = await fixture();
    // A private-channel message becomes a task, then its text is erased; a project member
    // outside the channel must not get the channel link either (the card hides it).
    const { channel, message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PRIVATE',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: 'private details',
    });
    const created = await createTaskFrom(workspace.slug, 'Task from private', message.id);
    const task = TaskResponseSchema.parse(await created.json());
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const member = await createUser('Project member', 'ul283-tombstone-member@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: member.id, role: 'MEMBER' },
    });

    const card = await getTask(workspace.slug, task.key, member.id);
    expect(card.status).toBe(200);
    expect(TaskResponseSchema.parse(await card.json()).sourceMessage).toEqual({
      messageId: message.id,
      channelId: channel.id,
      authorName: null,
      preview: null,
      deleted: true,
      channelReadable: false,
    });
  });

  it('hides the source text from a project member who cannot read the source channel', async () => {
    const { workspace, project } = await fixture();
    // The author discusses in a private channel and turns a message into a task.
    const { channel, message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PRIVATE',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body: 'private details',
    });
    const created = await createTaskFrom(workspace.slug, 'Task from private', message.id);
    const task = TaskResponseSchema.parse(await created.json());

    // Another project member can read tasks but is not in the private channel.
    const member = await createUser('Project member', 'ul283-member@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: member.id, role: 'MEMBER' },
    });

    const card = await getTask(workspace.slug, task.key, member.id);
    expect(card.status).toBe(200);
    expect(TaskResponseSchema.parse(await card.json()).sourceMessage).toEqual({
      messageId: message.id,
      channelId: channel.id,
      authorName: null,
      preview: null,
      deleted: false,
      channelReadable: false,
    });
  });
});

describe('PATCH …/tasks/:taskKey (UL-461)', () => {
  it('updates title and description, increments version and writes one event per field', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Old title');
    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: '  New title  ',
      description: '  New details  ',
    });

    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
      title: 'New title',
      description: 'New details',
      version: 2,
    });
    const events = await stand.prisma.taskEvent.findMany({ orderBy: { id: 'asc' } });
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'TITLE',
          before: 'Old title',
          after: 'New title',
          actorType: 'USER',
          actorId: DEFAULT_AUTHOR_ID,
          deliveryId: null,
        }),
        expect.objectContaining({
          kind: 'DESCRIPTION',
          before: 'Details of Old title',
          after: 'New details',
          actorType: 'USER',
          actorId: DEFAULT_AUTHOR_ID,
          deliveryId: null,
        }),
      ]),
    );
  });

  it('returns the unchanged task without an event or version increment for a no-op', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Same title');

    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Same title',
      description: 'Details of Same title',
    });

    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
      title: 'Same title',
      description: 'Details of Same title',
      version: 1,
    });
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });

  it('answers 409 with the current task for a stale version', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Original');
    const first = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'First patch',
    });
    expect(first.status).toBe(200);

    const stale = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Stale patch',
    });
    expect(stale.status).toBe(409);
    const conflict = TaskVersionConflictResponseSchema.parse(await stale.json());
    expect(conflict.task).toMatchObject({
      title: 'First patch',
      description: 'Details of Original',
      version: 2,
    });
    expect(await stand.prisma.taskEvent.count()).toBe(1);
  });

  it('answers 409 for a stale version even when the values are unchanged', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Original');
    const first = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Current title',
    });
    expect(first.status).toBe(200);

    const staleNoop = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Current title',
      description: 'Details of Original',
    });
    expect(staleNoop.status).toBe(409);
    expect(TaskVersionConflictResponseSchema.parse(await staleNoop.json()).task).toMatchObject({
      title: 'Current title',
      version: 2,
    });
    expect(await stand.prisma.taskEvent.count()).toBe(1);
  });

  it('clears a description with an empty string and records the full values', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Has details');

    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      description: '',
    });

    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
      description: '',
      version: 2,
    });
    const events = await stand.prisma.taskEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'DESCRIPTION',
      before: 'Details of Has details',
      after: '',
    });
  });

  it('writes an event only for fields that really changed in a mixed payload', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Original');

    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Changed',
      description: 'Details of Original',
    });

    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json()).version).toBe(2);
    const events = await stand.prisma.taskEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'TITLE', before: 'Original', after: 'Changed' });
  });

  it('keeps the resolved source message in success and conflict task payloads', async () => {
    const { workspace, project } = await fixture();
    const body = 'The original bug report from the discussion.';
    const { channel, message } = await addChannelMessage({
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      authorId: DEFAULT_AUTHOR_ID,
      memberIds: [DEFAULT_AUTHOR_ID],
      body,
    });
    const created = await createTaskFrom(workspace.slug, 'Task from chat', message.id);
    expect(created.status).toBe(201);
    const createdTask = TaskResponseSchema.parse(await created.json());

    const detail = await getTask(workspace.slug, createdTask.key);
    expect(detail.status).toBe(200);
    const detailSource = TaskResponseSchema.parse(await detail.json()).sourceMessage;
    expect(detailSource).toEqual({
      messageId: message.id,
      channelId: channel.id,
      authorName: 'test-user',
      preview: body,
      deleted: false,
      channelReadable: true,
    });

    const updated = await patchTask(workspace.slug, createdTask.key, {
      version: 1,
      title: 'Edited task from chat',
    });
    expect(updated.status).toBe(200);
    expect(TaskResponseSchema.parse(await updated.json()).sourceMessage).toEqual(detailSource);

    const stale = await patchTask(workspace.slug, createdTask.key, {
      version: 1,
      title: 'Stale edit',
    });
    expect(stale.status).toBe(409);
    const conflict = TaskVersionConflictResponseSchema.parse(await stale.json());
    expect(conflict.task).toMatchObject({ title: 'Edited task from chat', version: 2 });
    expect(conflict.task.sourceMessage).toEqual(detailSource);
  });

  it('pins the sourceMessage key as null in success and conflict payloads of a source-less task', async () => {
    const { workspace } = await fixture();
    const created = await createTask(workspace.slug, 'Source-less task');
    expect(created.status).toBe(201);

    const updated = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Edited source-less task',
    });
    expect(updated.status).toBe(200);
    // Key presence matters: clients replace their canonical card state with the detail
    // payload, so a source-less task must carry an explicit null, not a missing key.
    const updatedBody = (await updated.json()) as Record<string, unknown>;
    expect(updatedBody).toHaveProperty('sourceMessage', null);

    const stale = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Stale edit',
    });
    expect(stale.status).toBe(409);
    const conflictBody = (await stale.json()) as { task: Record<string, unknown> };
    expect(conflictBody.task).toHaveProperty('sourceMessage', null);
  });

  it('lets exactly one of two parallel edits at the same version win', async () => {
    const { workspace, project } = await fixture();
    const created = await createTask(workspace.slug, 'Original');
    expect(created.status).toBe(201);

    // Two distinct project members: their membership rows differ, so the membership-fact
    // lock cannot serialize the race — only the task row lock and the version-guarded
    // update decide the winner.
    const firstUser = await createUser('First editor', 'race-first@users.invalid');
    const secondUser = await createUser('Second editor', 'race-second@users.invalid');
    for (const user of [firstUser, secondUser]) {
      await stand.prisma.workspaceMember.create({
        data: { workspaceId: workspace.id, userId: user.id, role: 'MEMBER' },
      });
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: user.id, role: 'MEMBER' },
      });
    }

    const [first, second] = await Promise.all([
      patchTask(
        workspace.slug,
        'WEB-1',
        { version: 1, title: 'First winner candidate' },
        firstUser.id,
      ),
      patchTask(
        workspace.slug,
        'WEB-1',
        { version: 1, title: 'Second winner candidate' },
        secondUser.id,
      ),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const stored = await stand.prisma.task.findFirstOrThrow();
    expect(stored.version).toBe(2);
    expect(stored.title).toBeOneOf(['First winner candidate', 'Second winner candidate']);

    // The single recorded event belongs to the winner of the race: its `after` is exactly
    // the title the stored row ended up with, and both responses agree with the row.
    const events = await stand.prisma.taskEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'TITLE', before: 'Original', after: stored.title });

    const winner = first.status === 200 ? first : second;
    expect(TaskResponseSchema.parse(await winner.json())).toMatchObject({
      title: stored.title,
      version: 2,
    });
    const loser = first.status === 409 ? first : second;
    const conflict = TaskVersionConflictResponseSchema.parse(await loser.json());
    expect(conflict.task).toMatchObject({ title: stored.title, version: 2 });
  });

  it('validates the patch body', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Validated task');

    const empty = await patchTask(workspace.slug, 'WEB-1', { version: 1 });
    expect(empty.status).toBe(400);
    const emptyBody = ValidationErrorResponse.parse(await empty.json());
    expect(emptyBody.issues.map(({ code }) => code)).toContain('validation.empty_update');

    const unknown = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'x',
      unknown: true,
    });
    expect(unknown.status).toBe(400);
    const unknownBody = ValidationErrorResponse.parse(await unknown.json());
    expect(unknownBody.issues.map(({ code }) => code)).toContain('validation.unrecognized_keys');
  });

  it('hides a member outside the project and forbids a visible workspace admin', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Restricted task');

    const member = await createUser('Workspace member', 'taskpatch-member@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    const hidden = await patchTask(
      workspace.slug,
      'WEB-1',
      { version: 1, title: 'Hidden edit' },
      member.id,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'project.not_found' });

    const admin = await createUser('Workspace admin', 'taskpatch-admin@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    const forbidden = await patchTask(
      workspace.slug,
      'WEB-1',
      { version: 1, title: 'Admin edit' },
      admin.id,
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'task.write_forbidden' });
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });

  it('answers 404 for a task key of another project key or a missing number', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Existing task');

    for (const taskKey of ['WEB-2', 'PL-1']) {
      const response = await patchTask(workspace.slug, taskKey, {
        version: 1,
        title: 'Missing edit',
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'task.not_found' });
    }
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });
});

describe('task status (UL-280)', () => {
  async function listColumns(slug: string, userId = DEFAULT_AUTHOR_ID) {
    const app = stand.apps[0]!;
    return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/columns`, {
      headers: { authorization: await authorization(app, userId) },
    });
  }

  it('lists the project columns in board order', async () => {
    const { workspace } = await fixture();
    const response = await listColumns(workspace.slug);
    expect(response.status).toBe(200);
    const columns = ListBoardColumnsResponseSchema.parse(await response.json());
    expect(columns.map(({ name, category }) => ({ name, category }))).toEqual(
      BASE_BOARD_COLUMNS.map(({ name, category }) => ({ name, category })),
    );
  });

  it('hides the columns from a workspace member outside the project', async () => {
    const { workspace } = await fixture();
    const member = await createUser('Column outsider', 'columns-member@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    const response = await listColumns(workspace.slug, member.id);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'project.not_found' });
  });

  it('moves a task to a column of its project and records one status event', async () => {
    const { workspace, project } = await fixture();
    await createTask(workspace.slug, 'Status task');
    const todo = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'TODO' },
    });
    const review = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'REVIEW' },
    });

    const response = await patchTask(workspace.slug, 'WEB-1', { version: 1, columnId: review.id });
    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
      status: 'REVIEW',
      column: { id: review.id, name: review.name, category: 'REVIEW' },
      version: 2,
    });

    const listed = ListTasksResponseSchema.parse(await (await listTasks(workspace.slug)).json());
    expect(listed[0]).toMatchObject({ status: 'REVIEW', column: { id: review.id } });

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

  it('keeps the column name of the change after the column is renamed', async () => {
    const { workspace, project } = await fixture();
    await createTask(workspace.slug, 'Renamed column task');
    const done = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'DONE' },
    });
    await patchTask(workspace.slug, 'WEB-1', { version: 1, columnId: done.id });
    await stand.prisma.boardColumn.update({ where: { id: done.id }, data: { name: 'Shipped' } });

    const [event] = await stand.prisma.taskEvent.findMany();
    expect(event?.after).toEqual({ columnId: done.id, name: done.name, category: 'DONE' });
    const task = TaskResponseSchema.parse(await (await getTask(workspace.slug, 'WEB-1')).json());
    expect(task.column).toEqual({ id: done.id, name: 'Shipped', category: 'DONE' });
  });

  it('refuses a column of another project and a missing column the same way', async () => {
    const { workspace } = await fixture();
    const other = await fixture();
    await createTask(workspace.slug, 'Guarded task');
    const foreign = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: other.project.id, category: 'DONE' },
    });

    for (const columnId of [foreign.id, randomUUID()]) {
      const response = await patchTask(workspace.slug, 'WEB-1', { version: 1, columnId });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'task.column_not_in_project' });
    }
    const task = TaskResponseSchema.parse(await (await getTask(workspace.slug, 'WEB-1')).json());
    expect(task).toMatchObject({ status: 'TODO', version: 1 });
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });

  it('treats the current column as a no-op and a stale version as a conflict', async () => {
    const { workspace, project } = await fixture();
    await createTask(workspace.slug, 'Idle task');
    const todo = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'TODO' },
    });
    const same = await patchTask(workspace.slug, 'WEB-1', { version: 1, columnId: todo.id });
    expect(same.status).toBe(200);
    expect(TaskResponseSchema.parse(await same.json()).version).toBe(1);

    const shouted = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      columnId: todo.id.toUpperCase(),
    });
    expect(shouted.status).toBe(200);
    expect(TaskResponseSchema.parse(await shouted.json()).version).toBe(1);

    const stale = await patchTask(workspace.slug, 'WEB-1', { version: 7, columnId: todo.id });
    expect(stale.status).toBe(409);
    expect(TaskVersionConflictResponseSchema.parse(await stale.json()).task.column.id).toBe(
      todo.id,
    );
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });

  it('writes a title event and a status event for one patch changing both', async () => {
    const { workspace, project } = await fixture();
    await createTask(workspace.slug, 'Two changes');
    const inProgress = await stand.prisma.boardColumn.findFirstOrThrow({
      where: { projectId: project.id, category: 'IN_PROGRESS' },
    });
    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      title: 'Two changes, taken',
      columnId: inProgress.id,
    });
    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json()).version).toBe(2);
    const kinds = (await stand.prisma.taskEvent.findMany()).map(({ kind }) => kind).sort();
    expect(kinds).toEqual(['STATUS', 'TITLE']);
  });
});

describe('task priority and deadline (UL-279)', () => {
  it('starts a new task at MEDIUM without a deadline, in the card and the list', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Fresh task');

    const card = TaskResponseSchema.parse(await (await getTask(workspace.slug, 'WEB-1')).json());
    expect(card).toMatchObject({ priority: 'MEDIUM', dueAt: null });
    const list = ListTasksResponseSchema.parse(await (await listTasks(workspace.slug)).json());
    expect(list[0]).toMatchObject({ priority: 'MEDIUM', dueAt: null });
  });

  it('sets priority and a deadline, normalizing the offset to UTC, and writes changelog events', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Urgent task');

    const response = await patchTask(workspace.slug, 'WEB-1', {
      version: 1,
      priority: 'URGENT',
      dueAt: '2026-12-20T18:00:00+03:00',
    });
    expect(response.status).toBe(200);
    expect(TaskResponseSchema.parse(await response.json())).toMatchObject({
      priority: 'URGENT',
      dueAt: '2026-12-20T15:00:00.000Z',
      version: 2,
    });

    const list = ListTasksResponseSchema.parse(await (await listTasks(workspace.slug)).json());
    expect(list[0]).toMatchObject({ priority: 'URGENT', dueAt: '2026-12-20T15:00:00.000Z' });

    const events = await stand.prisma.taskEvent.findMany({ orderBy: { id: 'asc' } });
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'PRIORITY',
          actorType: 'USER',
          actorId: DEFAULT_AUTHOR_ID,
          before: { from: 'MEDIUM', fromString: 'Medium' },
          after: { to: 'URGENT', toString: 'Urgent' },
        }),
        expect.objectContaining({
          kind: 'DUE_AT',
          actorType: 'USER',
          actorId: DEFAULT_AUTHOR_ID,
          before: { from: null, fromString: null },
          after: { to: '2026-12-20T15:00:00.000Z', toString: '2026-12-20 15:00 UTC' },
        }),
      ]),
    );
  });

  it('moves and then clears the deadline, recording the previous value each time', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Moving deadline');
    await patchTask(workspace.slug, 'WEB-1', { version: 1, dueAt: '2026-12-20T15:00:00Z' });

    const moved = await patchTask(workspace.slug, 'WEB-1', {
      version: 2,
      dueAt: '2026-12-22T09:30:00Z',
    });
    expect(moved.status).toBe(200);
    const cleared = await patchTask(workspace.slug, 'WEB-1', { version: 3, dueAt: null });
    expect(cleared.status).toBe(200);
    expect(TaskResponseSchema.parse(await cleared.json())).toMatchObject({
      dueAt: null,
      version: 4,
    });

    const events = await stand.prisma.taskEvent.findMany({
      where: { kind: 'DUE_AT' },
      orderBy: { id: 'asc' },
    });
    expect(events.map(({ before, after }) => ({ before, after }))).toEqual([
      {
        before: { from: null, fromString: null },
        after: { to: '2026-12-20T15:00:00.000Z', toString: '2026-12-20 15:00 UTC' },
      },
      {
        before: { from: '2026-12-20T15:00:00.000Z', fromString: '2026-12-20 15:00 UTC' },
        after: { to: '2026-12-22T09:30:00.000Z', toString: '2026-12-22 09:30 UTC' },
      },
      {
        before: { from: '2026-12-22T09:30:00.000Z', fromString: '2026-12-22 09:30 UTC' },
        after: { to: null, toString: null },
      },
    ]);
  });

  it('treats the same instant in another offset, or clearing no deadline, as a no-op', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Same instant');
    await patchTask(workspace.slug, 'WEB-1', { version: 1, dueAt: '2026-12-20T15:00:00Z' });

    const sameInstant = await patchTask(workspace.slug, 'WEB-1', {
      version: 2,
      dueAt: '2026-12-20T18:00:00.000+03:00',
      priority: 'MEDIUM',
    });
    expect(sameInstant.status).toBe(200);
    expect(TaskResponseSchema.parse(await sameInstant.json()).version).toBe(2);
    expect(await stand.prisma.taskEvent.count()).toBe(1);

    await createTask(workspace.slug, 'No deadline');
    const clearNothing = await patchTask(workspace.slug, 'WEB-2', { version: 1, dueAt: null });
    expect(TaskResponseSchema.parse(await clearNothing.json()).version).toBe(1);
    expect(await stand.prisma.taskEvent.count()).toBe(1);
  });

  it('rejects an unknown priority and a deadline without a time or offset', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Validated deadline');

    for (const body of [
      { version: 1, priority: 'CRITICAL' },
      { version: 1, dueAt: '2026-12-20' },
      { version: 1, dueAt: '2026-12-20T15:00:00' },
    ]) {
      const response = await patchTask(workspace.slug, 'WEB-1', body);
      expect(response.status).toBe(400);
    }
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });
});
