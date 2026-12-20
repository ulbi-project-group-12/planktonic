// Removing a member from the workspace takes their tasks in every project off them (UL-771).
import { TASK_UPDATED_EVENT, TaskUpdatedEvent } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { Prisma, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });
const owner = DEFAULT_AUTHOR_ID;

afterEach(() => {
  vi.restoreAllMocks();
});

async function api(
  userId: string,
  method: 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/team${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const removeFromWorkspace = (actorId: string, targetId: string) =>
  api(actorId, 'DELETE', `/members/${targetId}`);
const removeFromProject = (actorId: string, key: string, targetId: string) =>
  api(actorId, 'DELETE', `/projects/${key}/members/${targetId}`);
const patchTask = (actorId: string, key: string, number: number, body: object) =>
  api(actorId, 'PATCH', `/projects/${key}/tasks/${key}-${String(number)}`, body);

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name.toLowerCase()}@users.invalid`,
      passwordHash: '!',
    },
  });
  return user.id;
}

async function createWorkspace(slug: string, memberIds: readonly string[]): Promise<string> {
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: owner, role: WsRole.OWNER },
          ...memberIds.map((userId) => ({ userId, role: WsRole.MEMBER })),
        ],
      },
    },
  });
  return workspace.id;
}

/** A project with the given members and one task per entry of `assignees`, numbered from 1. */
async function createProject(
  workspaceId: string,
  key: string,
  memberIds: readonly string[],
  assignees: readonly (string | null)[],
): Promise<{ id: string; tasks: string[] }> {
  const project = await stand.prisma.project.create({
    data: {
      workspaceId,
      key,
      name: key,
      taskSeq: assignees.length,
      members: { create: memberIds.map((userId) => ({ userId, role: ProjectRole.MEMBER })) },
      boardColumns: { create: [...BASE_BOARD_COLUMNS] },
    },
    include: { boardColumns: true },
  });
  const column = project.boardColumns.find(({ category }) => category === 'TODO')!;
  const tasks: string[] = [];
  for (const [index, assigneeId] of assignees.entries()) {
    const task = await stand.prisma.task.create({
      data: {
        projectId: project.id,
        number: index + 1,
        title: `${key} task ${String(index + 1)}`,
        description: '',
        authorId: owner,
        columnId: column.id,
        position: `a${String(index)}`,
        assigneeId,
      },
    });
    tasks.push(task.id);
  }
  return { id: project.id, tasks };
}

async function setup() {
  const leaver = await createUser('Leaver');
  const editor = await createUser('Editor');
  const workspaceId = await createWorkspace('team', [leaver, editor]);
  return { workspaceId, leaver, editor, everyone: [owner, leaver, editor] };
}

const stateOf = (taskId: string) =>
  stand.prisma.task.findUniqueOrThrow({
    where: { id: taskId },
    select: { assigneeId: true, version: true },
  });

const eventsOf = (taskId: string) =>
  stand.prisma.taskEvent.findMany({
    where: { taskId },
    orderBy: { id: 'asc' },
    select: { kind: true, actorType: true, actorId: true, before: true, after: true },
  });

const isWorkspaceMember = async (workspaceId: string, userId: string) =>
  (await stand.prisma.workspaceMember.count({ where: { workspaceId, userId } })) === 1;

/** Waits until a backend is queued behind `holderPid` and returns its pid. */
async function blockedBy(holderPid: number): Promise<number> {
  return waitFor(async () => {
    const [blocked] = await stand.prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
    `;
    expect(blocked).toBeDefined();
    return blocked!.pid;
  });
}

/**
 * Runs `during` while writes to `table` wait, and row locks and reads on it do not. A request
 * stops at its first write there, with every lock it took before that.
 */
async function whileWritesWait(
  table: 'project_members' | 'task_events',
  during: (holderPid: number) => Promise<void>,
): Promise<void> {
  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE ${Prisma.raw(table)} IN SHARE MODE`;
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await during(holder!.pid);
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
}

/** Counts the transactions of a removal: a deadlock victim is retried, so it would run twice. */
const spyOnRepository = (method: 'removeMember' | 'removeProjectMember') =>
  vi.spyOn(stand.apps[0]!.get(WorkspaceRepository), method);

describe('DELETE /workspaces/:slug/members/:userId and the tasks of the member (UL-771)', () => {
  it('clears the assignee in every project of the workspace and records it, and touches nothing else', async () => {
    const { workspaceId, leaver, editor, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver, editor, null, leaver]);
    const ops = await createProject(workspaceId, 'OPS', everyone, [leaver]);
    const otherWorkspaceId = await createWorkspace('other', [leaver]);
    const foreign = await createProject(otherWorkspaceId, 'WEB', [owner, leaver], [leaver]);

    expect((await removeFromWorkspace(owner, leaver.toUpperCase())).status).toBe(204);

    for (const taskId of [web.tasks[0]!, web.tasks[3]!, ops.tasks[0]!]) {
      expect(await stateOf(taskId)).toEqual({ assigneeId: null, version: 2 });
      expect(await eventsOf(taskId)).toEqual([
        {
          kind: 'ASSIGNEE',
          actorType: 'USER',
          actorId: owner,
          before: { id: leaver, name: 'Leaver' },
          after: null,
        },
      ]);
    }
    const untouched: [string, string | null][] = [
      [web.tasks[1]!, editor],
      [web.tasks[2]!, null],
      [foreign.tasks[0]!, leaver],
    ];
    for (const [taskId, assigneeId] of untouched) {
      expect(await stateOf(taskId)).toEqual({ assigneeId, version: 1 });
      expect(await eventsOf(taskId)).toEqual([]);
    }
    expect(await isWorkspaceMember(otherWorkspaceId, leaver)).toBe(true);
  });

  it('leaves the tasks alone when the removal is refused', async () => {
    const { workspaceId, leaver, editor, everyone } = await setup();
    const outsider = await createUser('Outsider');
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver]);

    expect((await removeFromWorkspace(editor, leaver)).status).toBe(403);
    expect((await removeFromWorkspace(outsider, leaver)).status).toBe(404);

    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: leaver, version: 1 });
    expect(await eventsOf(web.tasks[0]!)).toEqual([]);
  });

  it(
    'sends task:updated for every project to the remaining readers, and not to the removed member',
    async () => {
      const { workspaceId, leaver, editor, everyone } = await setup();
      await createProject(workspaceId, 'WEB', everyone, [leaver]);
      await createProject(workspaceId, 'OPS', everyone, [leaver]);
      const app = stand.apps[0]!;
      const reader = recordEvents(
        await stand.connect(app, 'reader', { as: editor }),
        TASK_UPDATED_EVENT,
        TaskUpdatedEvent.parse,
      );
      const removed = recordEvents(
        await stand.connect(app, 'removed', { as: leaver }),
        TASK_UPDATED_EVENT,
      );

      expect((await removeFromWorkspace(owner, leaver)).status).toBe(204);

      await reader.waitForCount(2);
      const byKey = [...reader.events].sort((a, b) => a.task.key.localeCompare(b.task.key));
      expect(byKey).toEqual(
        ['OPS', 'WEB'].map((projectKey) => ({
          workspaceSlug: 'team',
          task: {
            key: `${projectKey}-1`,
            projectKey,
            title: `${projectKey} task 1`,
            status: 'TODO',
          },
          version: 2,
        })),
      );
      await expect(removed.waitForCount(1, WAIT.timeout)).rejects.toThrow();
    },
    caseTimeout(2),
  );

  it('publishes task:updated only once the removal is visible to other transactions', async () => {
    const { workspaceId, leaver, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver]);
    const seen: unknown[] = [];
    vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders').mockImplementation(
      async () => {
        // Another connection: before the commit it would still read the old row.
        seen.push(await stand.prisma.task.findUnique({ where: { id: web.tasks[0]! } }));
      },
    );

    expect((await removeFromWorkspace(owner, leaver)).status).toBe(204);

    await waitFor(() => {
      expect(seen).toEqual([expect.objectContaining({ assigneeId: null, version: 2 })]);
    });
  });

  it('rolls everything back and publishes nothing when the history cannot be written', async () => {
    const { workspaceId, leaver, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver]);
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders');
    await stand.prisma.$executeRaw`
      ALTER TABLE task_events ADD CONSTRAINT ul771_refuse CHECK (kind <> 'ASSIGNEE') NOT VALID
    `;
    try {
      expect((await removeFromWorkspace(owner, leaver)).status).toBe(500);
    } finally {
      await stand.prisma.$executeRaw`ALTER TABLE task_events DROP CONSTRAINT ul771_refuse`;
    }

    expect(await isWorkspaceMember(workspaceId, leaver)).toBe(true);
    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: leaver, version: 1 });
    expect(await eventsOf(web.tasks[0]!)).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['an assignment to the member', null, 2],
    ['an edit of their task', 'leaver', 1],
  ] as const)(
    'waits for %s that came first, then clears the task',
    async (_name, assignee, assigneeEvents) => {
      const { workspaceId, leaver, editor, everyone } = await setup();
      const web = await createProject(workspaceId, 'WEB', everyone, [
        assignee === null ? null : leaver,
      ]);
      const removals = spyOnRepository('removeMember');
      let edit: Promise<Response> | undefined;
      let removal: Promise<Response> | undefined;

      await whileWritesWait('task_events', async (holderPid) => {
        edit = patchTask(editor, 'WEB', 1, {
          version: 1,
          ...(assignee === null ? { assigneeId: leaver } : { title: 'Edited' }),
        });
        const editPid = await blockedBy(holderPid);
        removal = removeFromWorkspace(owner, leaver);
        await blockedBy(editPid);
      });

      expect((await edit!).status).toBe(200);
      expect((await removal!).status).toBe(204);
      expect(removals).toHaveBeenCalledOnce();
      expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: null, version: 3 });
      const history = (await eventsOf(web.tasks[0]!)).filter(({ kind }) => kind === 'ASSIGNEE');
      expect(history).toHaveLength(assigneeEvents);
      expect(history.at(-1)).toMatchObject({ before: { id: leaver }, after: null });
    },
    caseTimeout(2),
  );

  it(
    'refuses an assignment to the member that came second, without a deadlock',
    async () => {
      const { workspaceId, leaver, editor, everyone } = await setup();
      const web = await createProject(workspaceId, 'WEB', everyone, [leaver, null]);
      const removals = spyOnRepository('removeMember');
      let removal: Promise<Response> | undefined;
      let assignment: Promise<Response> | undefined;

      // The removal stops with the workspace membership locked and the project one not yet. An
      // assignment that locked the project one first would close a cycle here.
      await whileWritesWait('project_members', async (holderPid) => {
        removal = removeFromWorkspace(owner, leaver);
        const removalPid = await blockedBy(holderPid);
        assignment = patchTask(editor, 'WEB', 2, { version: 1, assigneeId: leaver });
        await blockedBy(removalPid);
      });

      expect((await removal!).status).toBe(204);
      const refused = await assignment!;
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: 'task.assignee_not_member' });
      expect(removals).toHaveBeenCalledOnce();
      expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: null, version: 2 });
      expect(await stateOf(web.tasks[1]!)).toEqual({ assigneeId: null, version: 1 });
    },
    caseTimeout(2),
  );

  it(
    "lets a task of the member go to the removing admin meanwhile and keeps it the admin's",
    async () => {
      const { workspaceId, leaver, editor, everyone } = await setup();
      const web = await createProject(workspaceId, 'WEB', everyone, [leaver]);
      let removal: Promise<Response> | undefined;

      await whileWritesWait('project_members', async (holderPid) => {
        removal = removeFromWorkspace(owner, leaver);
        await blockedBy(holderPid);
        // Finishes while the removal holds its locks: the admin's own row is only share-locked.
        let status: number | undefined;
        void patchTask(editor, 'WEB', 1, { version: 1, assigneeId: owner }).then((response) => {
          status = response.status;
        });
        await waitFor(() => {
          expect(status).toBe(200);
        });
      });

      expect((await removal!).status).toBe(204);
      expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: owner, version: 2 });
      expect(await eventsOf(web.tasks[0]!)).toHaveLength(1);
    },
    caseTimeout(2),
  );

  it(
    'runs after a removal of the same member from one project and clears only what is left',
    async () => {
      const { workspaceId, leaver, everyone } = await setup();
      const web = await createProject(workspaceId, 'WEB', everyone, [leaver]);
      const ops = await createProject(workspaceId, 'OPS', everyone, [leaver]);
      const fromWorkspace = spyOnRepository('removeMember');
      const fromProject = spyOnRepository('removeProjectMember');
      let first: Promise<Response> | undefined;
      let second: Promise<Response> | undefined;

      await whileWritesWait('task_events', async (holderPid) => {
        first = removeFromProject(owner, 'WEB', leaver);
        const firstPid = await blockedBy(holderPid);
        second = removeFromWorkspace(owner, leaver);
        await blockedBy(firstPid);
      });

      expect((await first!).status).toBe(204);
      expect((await second!).status).toBe(204);
      expect(fromProject).toHaveBeenCalledOnce();
      expect(fromWorkspace).toHaveBeenCalledOnce();
      for (const taskId of [web.tasks[0]!, ops.tasks[0]!]) {
        expect(await stateOf(taskId)).toEqual({ assigneeId: null, version: 2 });
        expect(await eventsOf(taskId)).toHaveLength(1);
      }
    },
    caseTimeout(2),
  );
});
