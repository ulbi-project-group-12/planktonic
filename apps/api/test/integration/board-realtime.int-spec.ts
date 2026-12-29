// UL-299: the live board. A move sends `task:moved`, across two app instances (shared Postgres and
// Redis), to the live sessions of the people who may read the project's tasks at that moment
// (ADR-0006: no project rooms). Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, as in task-plaque-events.int-spec.ts: the instance
// that would have sent the unwanted event then sends a wanted one to the same user's room. One
// instance's broadcasts arrive in order, so once the control is there the other cannot come.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  BoardColumnsChangedEvent,
  type MoveTaskRequest,
  MoveTaskResponseSchema,
  PROJECT_ADDED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectAddedEvent,
  ProjectKey,
  ProjectRemovedEvent,
  TASK_MOVED_EVENT,
  TASK_UPDATED_EVENT,
  TaskMovedEvent,
  TaskResponseSchema,
  TaskUpdatedEvent,
  WorkspaceSlug,
} from '@app/contracts';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { TasksService } from '../../src/modules/tasks/tasks.service.js';
import { recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;
const WEB = ProjectKey.parse('WEB');

afterEach(() => {
  vi.restoreAllMocks();
});

/** A JSON POST as the seeded author on instance 1: the one that sends the events. */
async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${await apps[0]!.getUrl()}/api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: await authorization(apps[0]!) },
    body: JSON.stringify(body),
  });
}

/**
 * A fresh workspace with project WEB and three tasks in «To do»: the seeded author and `member`
 * are in the project, `outsider` is only in the workspace.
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
  const slug = WorkspaceSlug.parse(`team-${unique}`);
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: outsider.id, role: WsRole.MEMBER },
        ],
      },
      projects: {
        create: {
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
      },
    },
    include: { projects: { select: { id: true, boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const column = (category: 'TODO' | 'DONE') =>
    project.boardColumns.find((row) => row.category === category)!.id;
  const tasks = [];
  for (const title of ['One', 'Two', 'Three']) {
    const created = await post(`/workspaces/${slug}/projects/WEB/tasks`, { title });
    expect(created.status).toBe(201);
    tasks.push(TaskResponseSchema.parse(await created.json()));
  }
  const [one, two, three] = tasks;
  return {
    slug,
    projectId: project.id,
    member,
    outsider,
    todo: column('TODO'),
    done: column('DONE'),
    one: one!,
    two: two!,
    three: three!,
  };
}

type Team = Awaited<ReturnType<typeof team>>;

function requestMove(slug: string, taskKey: string, body: MoveTaskRequest) {
  return post(`/workspaces/${slug}/projects/WEB/tasks/${taskKey}/move`, body);
}

/** Moves the first card to the empty «Done» and returns the event it must send. */
async function moveOneToDone({ slug, one, done }: Team): Promise<TaskMovedEvent> {
  const response = await requestMove(slug, one.key, {
    toColumnId: done,
    beforeId: null,
    afterId: null,
    version: one.version,
  });
  expect(response.status).toBe(200);
  const moved = MoveTaskResponseSchema.parse(await response.json());
  return {
    workspaceSlug: slug,
    projectKey: WEB,
    taskId: one.id,
    taskKey: one.key,
    columnId: done,
    position: moved.position,
    version: one.version + 1,
  };
}

/** A client of `userId` on instance 2 that records the board events in arrival order. */
async function listenOnSecond(label: string, userId: string) {
  const client = await stand.connect(apps[1]!, label, { as: userId });
  const moved = recordEvents(client, TASK_MOVED_EVENT, TaskMovedEvent.parse);
  const columns = recordEvents(client, BOARD_COLUMNS_CHANGED_EVENT, BoardColumnsChangedEvent.parse);
  const removed = recordEvents(client, PROJECT_REMOVED_EVENT, ProjectRemovedEvent.parse);
  const publisher = apps[0]!.get(RealtimePublisher);
  return {
    client,
    updated: recordEvents(client, TASK_UPDATED_EVENT, TaskUpdatedEvent.parse),
    removed,
    /** Exactly these projects were announced as lost, each with the time it ended. */
    async expectRemoved(expected: Pick<ProjectRemovedEvent, 'workspaceSlug' | 'projectKey'>[]) {
      const control: ProjectRemovedEvent = {
        workspaceSlug: WorkspaceSlug.parse('control'),
        projectKey: ProjectKey.parse('CTL'),
      };
      publisher.publish(userRoom(userId), PROJECT_REMOVED_EVENT, control);
      await removed.waitForCount(expected.length + 1);
      expect(removed.events).toEqual([
        ...expected.map((project) => ({ ...project, removedAt: expect.any(String) as string })),
        control,
      ]);
    },
    /** Exactly these moves have arrived, and none is still on its way. */
    async expectMoves(expected: TaskMovedEvent[]) {
      const control: TaskMovedEvent = {
        workspaceSlug: WorkspaceSlug.parse('control'),
        projectKey: ProjectKey.parse('CTL'),
        taskId: '019a8f00-0000-7000-8000-000000000001',
        taskKey: 'CTL-1',
        columnId: '019a8f00-0000-7000-8000-000000000002',
        position: 'a0',
        version: 1,
      };
      publisher.publish(userRoom(userId), TASK_MOVED_EVENT, control);
      await moved.waitForCount(expected.length + 1);
      expect(moved.events).toEqual([...expected, control]);
    },
    /** The same for `board:columns:changed`. */
    async expectColumns(expected: BoardColumnsChangedEvent[]) {
      const control: BoardColumnsChangedEvent = {
        workspaceSlug: WorkspaceSlug.parse('control'),
        projectKey: ProjectKey.parse('CTL'),
      };
      publisher.publish(userRoom(userId), BOARD_COLUMNS_CHANGED_EVENT, control);
      await columns.waitForCount(expected.length + 1);
      expect(columns.events).toEqual([...expected, control]);
    },
  };
}

/** One more project of the workspace, with the seeded author as its only member. */
async function addProject(slug: string, key: string) {
  const response = await post(`/workspaces/${slug}/projects`, { name: key, key });
  expect(response.status).toBe(201);
}

async function removeFromWorkspace(slug: string, userId: string) {
  const response = await fetch(
    `${await apps[0]!.getUrl()}/api/workspaces/${slug}/members/${userId}`,
    { method: 'DELETE', headers: { authorization: await authorization(apps[0]!) } },
  );
  expect(response.status).toBe(204);
}

/**
 * The member sees a move and a column change, then `end` takes their access away through the real
 * route, on instance 1, while the socket on instance 2 stays open: the next ones pass them by.
 */
async function expectSilenceAfter(
  context: Team,
  end: { path: string; method: 'DELETE' | 'POST'; userId?: string },
) {
  const { slug, projectId, member, todo, one, two } = context;
  const former = await listenOnSecond('member', member.id);
  const columnsChanged = () =>
    apps[0]!.get(TasksService).publishColumnsChanged(slug, { id: projectId, key: WEB });
  const before = await moveOneToDone(context);
  await columnsChanged();

  const response = await fetch(`${await apps[0]!.getUrl()}/api${end.path}`, {
    method: end.method,
    headers: { authorization: await authorization(apps[0]!, end.userId) },
  });
  expect(response.status).toBe(204);
  // Back to another column, so this move would send `task:updated` as well.
  const moved = await requestMove(slug, one.key, {
    toColumnId: todo,
    beforeId: null,
    afterId: two.id,
    version: before.version,
  });
  expect(moved.status).toBe(200);
  await columnsChanged();

  await former.expectMoves([before]);
  await former.expectColumns([{ workspaceSlug: slug, projectKey: WEB }]);
  expect(former.updated.events).toMatchObject([{ version: before.version }]);
  return former;
}

describe('live board (UL-299)', () => {
  it('sends a move to another column to a project member on the other instance', async () => {
    const context = await team();
    const reader = await listenOnSecond('member', context.member.id);

    const event = await moveOneToDone(context);

    await reader.expectMoves([event]);
    // Everything that shows the status still hears about it.
    await reader.updated.waitForCount(1);
    expect(reader.updated.events).toMatchObject([
      { task: { key: context.one.key, status: 'DONE' }, version: event.version },
    ]);
  });

  it('sends a move inside one column too, as task:moved alone', async () => {
    const { slug, member, todo, one, three } = await team();
    const reader = await listenOnSecond('member', member.id);

    const response = await requestMove(slug, three.key, {
      toColumnId: todo,
      beforeId: null,
      afterId: one.id,
      version: three.version,
    });

    expect(response.status).toBe(200);
    const { position } = MoveTaskResponseSchema.parse(await response.json());
    await reader.expectMoves([
      {
        workspaceSlug: slug,
        projectKey: WEB,
        taskId: three.id,
        taskKey: three.key,
        columnId: todo,
        position,
        version: three.version + 1,
      },
    ]);
    expect(reader.updated.events).toEqual([]);
  });

  it('publishes a move only once other transactions can see it', async () => {
    const context = await team();
    const publisher = apps[0]!.get(RealtimePublisher);
    const seen: unknown[] = [];
    vi.spyOn(publisher, 'publishToTaskReaders').mockImplementation(async (...[, event]) => {
      if (event !== TASK_MOVED_EVENT) return;
      // Another connection than the one of the move: it sees committed rows only.
      seen.push(
        await stand.prisma.task.findUniqueOrThrow({
          where: { id: context.one.id },
          select: { columnId: true, version: true },
        }),
      );
    });

    const event = await moveOneToDone(context);

    expect(seen).toEqual([{ columnId: context.done, version: event.version }]);
  });

  it('publishes nothing for a move that was refused', async () => {
    const context = await team();
    const { slug, member, one, two, done } = context;
    const reader = await listenOnSecond('member', member.id);
    const refused = async (taskKey: string, body: MoveTaskRequest) =>
      (await requestMove(slug, taskKey, body)).status;

    const stale = one.version + 1;
    const empty = { toColumnId: done, beforeId: null, afterId: null };
    expect(await refused(one.key, { ...empty, version: stale })).toBe(409);
    expect(await refused(one.key, { ...empty, beforeId: two.id, version: one.version })).toBe(400);

    await reader.expectMoves([]);
    expect(reader.updated.events).toEqual([]);
  });

  it('sends nothing to a workspace member outside the project', async () => {
    const context = await team();
    const outside = await listenOnSecond('outsider', context.outsider.id);

    await moveOneToDone(context);

    await outside.expectMoves([]);
  });

  it('sends nothing to somebody removed from the project a moment ago', async () => {
    const context = await team();
    const { projectId, member } = context;
    // The socket stays connected: the recipients are read for each event.
    const former = await listenOnSecond('member', member.id);
    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId, userId: member.id } },
    });

    await moveOneToDone(context);
    await apps[0]!.get(TasksService).publishColumnsChanged(context.slug, {
      id: projectId,
      key: WEB,
    });

    await former.expectMoves([]);
    await former.expectColumns([]);
  });

  it('stops at the removal of a member from the project (UL-300)', async () => {
    const context = await team();
    const { slug, member } = context;

    const former = await expectSilenceAfter(context, {
      path: `/workspaces/${slug}/projects/WEB/members/${member.id}`,
      method: 'DELETE',
    });

    expect(former.removed.events).toMatchObject([{ workspaceSlug: slug, projectKey: WEB }]);
  });

  it('stops when a member leaves the project (UL-300)', async () => {
    const context = await team();
    const { slug, member } = context;

    const former = await expectSilenceAfter(context, {
      path: `/workspaces/${slug}/projects/WEB/leave`,
      method: 'POST',
      userId: member.id,
    });

    expect(former.removed.events).toMatchObject([{ workspaceSlug: slug, projectKey: WEB }]);
  });

  it('stops at the removal of a member from the workspace and names their project (UL-300)', async () => {
    const context = await team();
    const { slug, member } = context;
    await addProject(slug, 'OPS');

    const former = await expectSilenceAfter(context, {
      path: `/workspaces/${slug}/members/${member.id}`,
      method: 'DELETE',
    });

    // OPS is a project they never had: a MEMBER of the workspace does not hear of it.
    await former.expectRemoved([{ workspaceSlug: slug, projectKey: WEB }]);
  });

  it('names every project to a removed workspace admin, who read them by role (UL-300)', async () => {
    const context = await team();
    const { slug, member, outsider } = context;
    await addProject(slug, 'OPS');
    await stand.prisma.workspaceMember.updateMany({
      where: { userId: outsider.id, workspace: { slug } },
      data: { role: WsRole.ADMIN },
    });
    const admin = await listenOnSecond('admin', outsider.id);
    const colleague = await listenOnSecond('colleague', member.id);

    await removeFromWorkspace(slug, outsider.id);

    await admin.expectRemoved([
      { workspaceSlug: slug, projectKey: ProjectKey.parse('OPS') },
      { workspaceSlug: slug, projectKey: WEB },
    ]);
    await colleague.expectRemoved([]);
  });

  it('dates the end of a workspace membership before a new project membership (UL-300)', async () => {
    const { slug, member } = await team();
    const former = await listenOnSecond('member', member.id);
    const added = recordEvents(former.client, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    await removeFromWorkspace(slug, member.id);
    await stand.prisma.workspaceMember.create({
      data: {
        user: { connect: { id: member.id } },
        workspace: { connect: { slug } },
        role: WsRole.MEMBER,
      },
    });
    const response = await post(`/workspaces/${slug}/projects/WEB/members`, { userId: member.id });
    expect(response.status).toBe(201);

    await former.removed.waitForCount(1);
    await added.waitForCount(1);
    expect(Date.parse(former.removed.events[0]!.removedAt!)).toBeLessThanOrEqual(
      Date.parse(added.events[0]!.addedAt!),
    );
  });

  it('sends moves to somebody added to the project while their socket was open', async () => {
    const context = await team();
    const { projectId, outsider } = context;
    const added = await listenOnSecond('outsider', outsider.id);
    await stand.prisma.projectMember.create({
      data: { projectId, userId: outsider.id, role: ProjectRole.MEMBER },
    });

    const event = await moveOneToDone(context);

    await added.expectMoves([event]);
  });

  it('tells the project members, and nobody else, that the columns changed', async () => {
    const { slug, projectId, member, outsider } = await team();
    const reader = await listenOnSecond('member', member.id);
    const outside = await listenOnSecond('outsider', outsider.id);

    await apps[0]!.get(TasksService).publishColumnsChanged(slug, { id: projectId, key: WEB });

    await reader.expectColumns([{ workspaceSlug: slug, projectKey: WEB }]);
    await outside.expectColumns([]);
  });

  it('tells the project members about a new task once, and nobody else (UL-1022)', async () => {
    const { slug, member, outsider } = await team();
    const reader = await listenOnSecond('member', member.id);
    const outside = await listenOnSecond('outsider', outsider.id);
    const input = { title: 'Four', clientRequestId: randomUUID() };
    const create = async () => {
      const response = await post(`/workspaces/${slug}/projects/WEB/tasks`, input);
      expect(response.status).toBe(201);
      return TaskResponseSchema.parse(await response.json());
    };

    const { key } = await create();
    await create();
    // Another change after the repeat: an event of the repeat would come between the two.
    input.clientRequestId = randomUUID();
    const { key: next } = await create();

    await reader.updated.waitForCount(2);
    expect(reader.updated.events).toEqual(
      [key, next].map((taskKey) => ({
        workspaceSlug: slug,
        task: { key: taskKey, projectKey: 'WEB', title: 'Four', status: 'TODO' },
        version: 1,
      })),
    );
    await outside.expectMoves([]);
    expect(outside.updated.events).toEqual([]);
  });
});
