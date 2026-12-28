// UL-412: task numbers from SQL. Tasks are created, moved and blocked through the api; only the
// event times are then set by hand, to place them around the period. Run with
// `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { TaskResponseSchema } from '@app/contracts';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { TaskNumbersRepository } from '../../src/modules/tasks/task-numbers.repository.js';
import { TaskNumbersService } from '../../src/modules/tasks/task-numbers.service.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'] });

const FROM = new Date('2026-12-14T00:00:00.000Z');
const TO = new Date('2026-12-21T00:00:00.000Z');
const BEFORE = new Date('2026-12-07T12:00:00.000Z');
const INSIDE = new Date('2026-12-15T12:00:00.000Z');
const LATER = new Date('2026-12-17T12:00:00.000Z');
const NEXT_WEEK = new Date('2026-12-22T12:00:00.000Z');

async function request(path: string, method: string, body: object): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: await authorization(app) },
    body: JSON.stringify(body),
  });
}

/** A workspace of the seeded author (its owner and a member of both projects WEB and APP). */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const user = async (name: string, role: WsRole, workspaceId: string) => {
    const { id } = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name,
        email: `${name}-${unique}@users.invalid`,
        passwordHash: '!',
      },
      select: { id: true },
    });
    await stand.prisma.workspaceMember.create({ data: { workspaceId, userId: id, role } });
    return { id };
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER } },
    },
    select: { id: true, slug: true },
  });
  const project = (key: string) =>
    stand.prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key,
        name: key,
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: ProjectRole.MEMBER } },
        boardColumns: { create: [...BASE_BOARD_COLUMNS] },
      },
      include: { boardColumns: true },
    });
  const web = await project('WEB');
  const app = await project('APP');
  return {
    workspace,
    web,
    app,
    member: await user('member', WsRole.MEMBER, workspace.id),
    admin: await user('admin', WsRole.ADMIN, workspace.id),
  };
}

type Project = Awaited<ReturnType<typeof team>>['web'];

async function newTask(slug: string, project: Project, title = 'Task') {
  const base = `/workspaces/${slug}/projects/${project.key}/tasks`;
  const created = await request(base, 'POST', { title });
  expect(created.status).toBe(201);
  const task = TaskResponseSchema.parse(await created.json());
  let version = task.version;
  const patch = async (body: object, at: Date) => {
    const response = await request(`${base}/${task.key}`, 'PATCH', { version, ...body });
    expect(response.status).toBe(200);
    version = TaskResponseSchema.parse(await response.json()).version;
    const last = await stand.prisma.taskEvent.findFirstOrThrow({
      where: { taskId: task.id },
      orderBy: { id: 'desc' },
    });
    await stand.prisma.taskEvent.update({ where: { id: last.id }, data: { createdAt: at } });
  };
  const column = (name: string) => {
    const found = project.boardColumns.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`No column ${name}`);
    return found.id;
  };
  return {
    id: task.id,
    key: task.key,
    move: (name: string, at: Date) => patch({ columnId: column(name) }, at),
    moveTo: (columnId: string, at: Date) => patch({ columnId }, at),
    block: (blockedReason: string | null, at: Date) => patch({ blockedReason }, at),
  };
}

function numbers(projectId: string, from = FROM, to = TO) {
  return stand.apps[0]!.get(TaskNumbersRepository).forProject(projectId, from, to);
}

describe('closed tasks of a period (UL-412)', () => {
  it('counts a task closed, reopened and closed again once, with the later time', async () => {
    const { workspace, web } = await team();
    const task = await newTask(workspace.slug, web, 'Ship it');
    await task.move('Done', INSIDE);
    await task.move('To do', INSIDE);
    await task.move('Done', LATER);

    expect((await numbers(web.id)).closed).toEqual({
      count: 1,
      tasks: [{ id: task.id, key: task.key, title: 'Ship it', assigneeId: null, closedAt: LATER }],
    });
  });

  it('leaves out a task reopened since and one closed before the period', async () => {
    const { workspace, web } = await team();
    const reopened = await newTask(workspace.slug, web);
    await reopened.move('Done', INSIDE);
    await reopened.move('Review', NEXT_WEEK);
    const old = await newTask(workspace.slug, web);
    await old.move('Done', BEFORE);

    expect((await numbers(web.id)).closed).toEqual({ count: 0, tasks: [] });
  });

  it('includes a task closed exactly at `from` and not one closed exactly at `to`', async () => {
    const { workspace, web } = await team();
    const first = await newTask(workspace.slug, web);
    await first.move('Done', FROM);
    const last = await newTask(workspace.slug, web);
    await last.move('Done', TO);

    const { closed } = await numbers(web.id);
    expect(closed.tasks.map((task) => task.id)).toEqual([first.id]);
    expect(closed.count).toBe(1);
  });

  it('does not close a task again on a move between two DONE columns', async () => {
    const { workspace, web } = await team();
    const released = await stand.prisma.boardColumn.create({
      data: { projectId: web.id, name: 'Released', category: 'DONE', position: 'a4' },
    });
    const task = await newTask(workspace.slug, web);
    await task.move('Done', INSIDE);
    await task.moveTo(released.id, NEXT_WEEK);

    expect((await numbers(web.id)).closed.count).toBe(1);
    expect((await numbers(web.id, TO, new Date('2026-12-28T00:00:00.000Z'))).closed.count).toBe(0);
  });

  it('reads the category the event recorded, not the one the column has now', async () => {
    const { workspace, web } = await team();
    const task = await newTask(workspace.slug, web);
    await task.move('Review', INSIDE);
    await task.move('Done', INSIDE);
    await stand.prisma.boardColumn.update({
      where: { id: web.boardColumns.find((column) => column.name === 'Review')!.id },
      data: { name: 'Shipped', category: 'DONE' },
    });

    expect((await numbers(web.id)).closed.count).toBe(1);
  });

  it('keeps another project out and forgets a deleted task', async () => {
    const { workspace, web, app } = await team();
    const mine = await newTask(workspace.slug, web);
    await mine.move('Done', INSIDE);
    const other = await newTask(workspace.slug, app);
    await other.move('Done', INSIDE);
    await other.block('Elsewhere', INSIDE);
    const blockedElsewhere = await newTask(workspace.slug, app);
    await blockedElsewhere.block('Elsewhere', INSIDE);

    const result = await numbers(web.id);
    expect(result.closed.tasks.map((task) => task.id)).toEqual([mine.id]);
    expect(result.blockers).toEqual({ count: 0, tasks: [] });

    await stand.prisma.task.delete({ where: { id: mine.id } });
    expect((await numbers(web.id)).closed.count).toBe(0);
  });

  it('gives the full count beside a capped list, newest first', async () => {
    const { web } = await team();
    const done = web.boardColumns.find((column) => column.category === 'DONE')!;
    const ids = Array.from({ length: 51 }, () => randomUUID());
    await stand.prisma.task.createMany({
      data: ids.map((id, index) => ({
        id,
        projectId: web.id,
        number: index + 1,
        title: 'Bulk',
        authorId: DEFAULT_AUTHOR_ID,
        columnId: done.id,
        blockedReason: null,
        position: `b${String(index).padStart(3, '0')}`,
      })),
    });
    await stand.prisma.taskEvent.createMany({
      data: ids.map((taskId, index) => ({
        taskId,
        actorType: 'SYSTEM' as const,
        kind: 'STATUS',
        before: { category: 'TODO' },
        after: { category: 'DONE' },
        createdAt: new Date(INSIDE.getTime() + index * 1000),
      })),
    });

    const { closed } = await numbers(web.id);
    expect(closed.count).toBe(51);
    expect(closed.tasks.map((task) => task.id)).toEqual(ids.slice(1).reverse());
  });
});

describe('open blockers (UL-412)', () => {
  it('counts a blocked task until it is unblocked or done', async () => {
    const { workspace, web } = await team();
    const stuck = await newTask(workspace.slug, web, 'Stuck');
    await stuck.block('No access', BEFORE);
    const unblocked = await newTask(workspace.slug, web);
    await unblocked.block('API', INSIDE);
    await unblocked.block(null, LATER);
    const done = await newTask(workspace.slug, web);
    await done.block('API', INSIDE);
    await done.move('Done', LATER);

    // Blockers are "now": a block older than the period is still one.
    expect((await numbers(web.id)).blockers).toEqual({
      count: 1,
      tasks: [
        {
          id: stuck.id,
          key: stuck.key,
          title: 'Stuck',
          assigneeId: null,
          reason: 'No access',
          blockedSince: BEFORE,
        },
      ],
    });
  });

  it('keeps the start when the reason is edited and takes the later start after unblocking', async () => {
    const { workspace, web } = await team();
    const edited = await newTask(workspace.slug, web);
    await edited.block('API', BEFORE);
    await edited.block('Design', LATER);
    const again = await newTask(workspace.slug, web);
    await again.block('API', BEFORE);
    await again.block(null, INSIDE);
    await again.block('API again', INSIDE);

    expect(
      (await numbers(web.id)).blockers.tasks.map(({ id, reason, blockedSince }) => ({
        id,
        reason,
        blockedSince,
      })),
    ).toEqual([
      { id: again.id, reason: 'API again', blockedSince: INSIDE },
      { id: edited.id, reason: 'Design', blockedSince: BEFORE },
    ]);
  });
});

describe('the two lists of task numbers (UL-412)', () => {
  it('are one moment: a task finished between the reads stays a blocker', async () => {
    const { workspace, web } = await team();
    const task = await newTask(workspace.slug, web);
    await task.block('API', INSIDE);
    const provider: unknown = stand.apps[0]!.get(TaskNumbersRepository);
    const repository = provider as {
      blockers(tx: unknown, projectId: string): Promise<unknown>;
    };
    const blockers = repository.blockers.bind(repository);
    const spy = vi.spyOn(repository, 'blockers').mockImplementationOnce(async (tx, projectId) => {
      // Committed on another connection, after `closed` was read.
      await task.move('Done', LATER);
      return blockers(tx, projectId);
    });

    const result = await numbers(web.id);
    spy.mockRestore();

    expect(result.closed.count).toBe(0);
    expect(result.blockers.tasks.map(({ id }) => id)).toEqual([task.id]);
    expect((await numbers(web.id)).closed.count).toBe(1);
  });
});

describe('access to task numbers (UL-412)', () => {
  const read = (userId: string, workspaceId: string, projectId: string) =>
    stand.apps[0]!.get(TaskNumbersService).forReader(
      { id: userId },
      { workspaceId, projectId },
      FROM,
      TO,
    );

  it('refuses a workspace member outside the project and a removed project member with 404', async () => {
    const { workspace, web, member } = await team();
    await expect(read(member.id, workspace.id, web.id)).rejects.toMatchObject({ status: 404 });

    const membership = { projectId: web.id, userId: member.id };
    await stand.prisma.projectMember.create({ data: { ...membership, role: ProjectRole.MEMBER } });
    await expect(read(member.id, workspace.id, web.id)).resolves.toBeDefined();
    await stand.prisma.projectMember.delete({ where: { projectId_userId: membership } });
    await expect(read(member.id, workspace.id, web.id)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a workspace admin outside the project with 403', async () => {
    const { workspace, web, admin } = await team();
    await expect(read(admin.id, workspace.id, web.id)).rejects.toMatchObject({
      status: 403,
      response: { code: 'task.read_forbidden' },
    });
  });

  it("does not give another workspace's project", async () => {
    const mine = await team();
    const theirs = await team();
    await expect(read(mine.admin.id, mine.workspace.id, theirs.web.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(read(mine.admin.id, theirs.workspace.id, theirs.web.id)).rejects.toMatchObject({
      status: 404,
    });
  });
});
