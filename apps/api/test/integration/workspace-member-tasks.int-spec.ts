// Removing a member from the workspace takes their tasks in every project off them (UL-771), the
// tasks of people removed before that (UL-807), and task edits that deadlock with a removal.
import { readdir, readFile } from 'node:fs/promises';
import { TASK_MOVED_EVENT, TASK_UPDATED_EVENT, TaskUpdatedEvent } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { Prisma, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { TasksRepository } from '../../src/modules/tasks/tasks.repository.js';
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
  method: 'PATCH' | 'DELETE' | 'POST',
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
): Promise<{ id: string; tasks: string[]; columns: { id: string; category: string }[] }> {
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
  const tasks = await stand.prisma.task.createManyAndReturn({
    data: assignees.map((assigneeId, index) => ({
      projectId: project.id,
      number: index + 1,
      title: `${key} task ${String(index + 1)}`,
      description: '',
      authorId: owner,
      columnId: column.id,
      position: `a${String(index)}`,
      assigneeId,
    })),
    select: { id: true, number: true },
  });
  tasks.sort((one, two) => one.number - two.number);
  return { id: project.id, tasks: tasks.map(({ id }) => id), columns: project.boardColumns };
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

/** Waits until `count` backends are queued behind any of `holderPids` and returns their pids. */
async function allBlockedBy(holderPids: number[], count: number): Promise<number[]> {
  return waitFor(async () => {
    const blocked = await stand.prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) && ${holderPids}::int[]
    `;
    expect(blocked).toHaveLength(count);
    return blocked.map(({ pid }) => pid);
  });
}

/** Waits until a backend is queued behind `holderPid` and returns its pid. */
const blockedBy = async (holderPid: number) => (await allBlockedBy([holderPid], 1))[0]!;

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

  it('refuses to assign a workspace member who is not in the project, and clears an old assignment of theirs', async () => {
    const { workspaceId, leaver, editor } = await setup();
    const web = await createProject(workspaceId, 'WEB', [owner, editor], [null, leaver]);

    const refused = await patchTask(editor, 'WEB', 1, { version: 1, assigneeId: leaver });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'task.assignee_not_member' });
    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: null, version: 1 });

    expect((await removeFromWorkspace(owner, leaver)).status).toBe(204);
    expect(await stateOf(web.tasks[1]!)).toEqual({ assigneeId: null, version: 2 });
    expect(await eventsOf(web.tasks[1]!)).toHaveLength(1);
  });

  it(
    'clears the tasks once when the same person is removed twice at the same time',
    async () => {
      const { workspaceId, leaver, everyone } = await setup();
      const web = await createProject(workspaceId, 'WEB', everyone, [leaver, leaver]);
      const publish = vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders');
      let first: Promise<Response> | undefined;
      let second: Promise<Response> | undefined;

      await whileWritesWait('task_events', async (holderPid) => {
        first = removeFromWorkspace(owner, leaver);
        const firstPid = await blockedBy(holderPid);
        second = removeFromWorkspace(owner, leaver);
        await blockedBy(firstPid);
      });

      expect((await first!).status).toBe(204);
      expect((await second!).status).toBe(409);
      for (const taskId of web.tasks) {
        expect(await stateOf(taskId)).toEqual({ assigneeId: null, version: 2 });
        expect(await eventsOf(taskId)).toHaveLength(1);
      }
      await waitFor(() => {
        expect(publish).toHaveBeenCalledTimes(2);
      });
    },
    caseTimeout(3),
  );

  it('removes a member with a thousand tasks within the transaction limit', async () => {
    const { workspaceId, leaver, everyone } = await setup();
    const assignees = Array.from({ length: 1_000 }, () => leaver);
    const web = await createProject(workspaceId, 'WEB', everyone, assignees);
    // The thousand announcements after the commit are not part of the request.
    vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders').mockResolvedValue();

    const startedAt = performance.now();
    const removed = await removeFromWorkspace(owner, leaver);
    const elapsed = Math.round(performance.now() - startedAt);
    // No bound of our own: past Prisma's 5 s transaction limit the request itself fails.
    console.log(`removal of a member with 1000 tasks: ${String(elapsed)} ms`);

    expect(removed.status).toBe(204);
    expect(
      await stand.prisma.task.count({
        where: { projectId: web.id, assigneeId: null, version: 2 },
      }),
    ).toBe(1_000);
    expect(await stand.prisma.taskEvent.count({ where: { kind: 'ASSIGNEE' } })).toBe(1_000);
  });
});

describe('a task edit that Postgres aborts as a deadlock victim (UL-807)', () => {
  /** Fails the first insert into `table` as a deadlock, with everything before it written. */
  async function failFirstInsert(
    table: 'outbox' | 'task_events',
    during: () => Promise<void>,
  ): Promise<void> {
    // A sequence is not rolled back with the victim, so only the first attempt fails.
    await stand.prisma.$executeRaw`CREATE SEQUENCE ul807_attempts`;
    try {
      await stand.prisma.$executeRaw`
        CREATE FUNCTION ul807_deadlock() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('ul807_attempts') = 1 THEN
            RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
          END IF;
          RETURN NULL;
        END $$
      `;
      await stand.prisma.$executeRaw`
        CREATE TRIGGER ul807_deadlock AFTER INSERT ON ${Prisma.raw(table)}
        FOR EACH ROW EXECUTE FUNCTION ul807_deadlock()
      `;
      await during();
    } finally {
      await stand.prisma.$executeRaw`DROP FUNCTION IF EXISTS ul807_deadlock() CASCADE`;
      await stand.prisma.$executeRaw`DROP SEQUENCE ul807_attempts`;
    }
  }

  it('repeats the PATCH with one history entry, one notification and one event', async () => {
    const { workspaceId, leaver, editor, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [null]);
    const attempts = vi.spyOn(stand.apps[0]!.get(TasksRepository), 'updateTask');
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders');

    await failFirstInsert('outbox', async () => {
      const edited = await patchTask(editor, 'WEB', 1, {
        version: 1,
        title: 'Edited',
        assigneeId: leaver,
      });
      expect(edited.status).toBe(200);
    });

    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: leaver, version: 2 });
    expect((await eventsOf(web.tasks[0]!)).map(({ kind }) => kind).sort()).toEqual([
      'ASSIGNEE',
      'TITLE',
    ]);
    expect(await stand.prisma.outbox.count({ where: { type: 'task.assigned' } })).toBe(1);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('repeats a board move with one history entry and one event of each type', async () => {
    const { workspaceId, editor, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [null]);
    const attempts = vi.spyOn(stand.apps[0]!.get(TasksRepository), 'moveTask');
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimePublisher), 'publishToTaskReaders');

    await failFirstInsert('task_events', async () => {
      const moved = await api(editor, 'POST', '/projects/WEB/tasks/WEB-1/move', {
        version: 1,
        toColumnId: web.columns.find(({ category }) => category === 'DONE')!.id,
        beforeId: null,
        afterId: null,
      });
      expect(moved.status).toBe(200);
    });

    expect(attempts).toHaveBeenCalledTimes(2);
    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: null, version: 2 });
    expect(await eventsOf(web.tasks[0]!)).toHaveLength(1);
    // One of each, both of the attempt that was committed: the aborted one has published nothing.
    expect(publish.mock.calls.map(([, event, payload]) => [event, payload])).toEqual([
      [TASK_MOVED_EVENT, expect.objectContaining({ taskKey: 'WEB-1', version: 2 })],
      [TASK_UPDATED_EVENT, expect.objectContaining({ version: 2 })],
    ]);
  });

  it(
    'settles two removals and two edits that hand the tasks of each member to the other',
    async () => {
      const { workspaceId, leaver, editor, everyone } = await setup();
      const second = await createUser('Second');
      await stand.prisma.workspaceMember.create({
        data: { workspaceId, userId: second, role: WsRole.MEMBER },
      });
      const web = await createProject(workspaceId, 'WEB', [...everyone, second], [leaver, second]);
      let removals: Promise<Response>[] = [];
      let edits: Promise<Response>[] = [];

      // Both removals hold their membership; each edit then holds a task and waits for the other
      // member. Released, the removals go for those tasks and close the cycle.
      await whileWritesWait('project_members', async (holderPid) => {
        removals = [removeFromWorkspace(owner, leaver), removeFromWorkspace(owner, second)];
        const removalPids = await allBlockedBy([holderPid], 2);
        edits = [
          patchTask(editor, 'WEB', 1, { version: 1, assigneeId: second }),
          patchTask(editor, 'WEB', 2, { version: 1, assigneeId: leaver }),
        ];
        await allBlockedBy(removalPids, 2);
      });

      expect((await Promise.all(removals)).map(({ status }) => status)).toEqual([204, 204]);
      for (const edit of await Promise.all(edits)) {
        // Done before the retried removal, refused (no member any more) or stale.
        expect([200, 400, 409]).toContain(edit.status);
      }
      for (const taskId of web.tasks) {
        const { assigneeId, version } = await stateOf(taskId);
        expect(assigneeId).toBeNull();
        expect(await eventsOf(taskId)).toHaveLength(version - 1);
      }
    },
    caseTimeout(2),
  );
});

describe('the migration that unassigns people removed earlier (UL-807)', () => {
  async function runMigration(): Promise<void> {
    const folder = new URL('../../prisma/migrations/', import.meta.url);
    const name = (await readdir(folder)).find((entry) =>
      entry.endsWith('_unassign_past_workspace_members'),
    );
    await stand.prisma.$executeRawUnsafe(
      await readFile(new URL(`${name!}/migration.sql`, folder), 'utf8'),
    );
  }

  /** What removals did before UL-771: the memberships go, the assignment stays. */
  async function removeTheOldWay(workspaceId: string, userId: string): Promise<void> {
    await stand.prisma.projectMember.deleteMany({ where: { userId, project: { workspaceId } } });
    await stand.prisma.workspaceMember.deleteMany({ where: { userId, workspaceId } });
  }

  it('clears only the tasks of people outside the workspace, records it, and does nothing twice', async () => {
    const { workspaceId, leaver, editor, everyone } = await setup();
    const inactive = await createUser('Inactive');
    const otherWorkspaceId = await createWorkspace('other', [leaver, inactive]);
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver, editor, null]);
    const ops = await createProject(workspaceId, 'OPS', [owner], [leaver, editor]);
    const foreign = await createProject(otherWorkspaceId, 'WEB', [leaver], [leaver, inactive]);
    await stand.prisma.user.update({
      where: { id: inactive },
      data: { deactivatedAt: new Date() },
    });
    await removeTheOldWay(workspaceId, leaver);

    for (let run = 0; run < 2; run += 1) {
      await runMigration();

      for (const taskId of [web.tasks[0]!, ops.tasks[0]!]) {
        expect(await stateOf(taskId)).toEqual({ assigneeId: null, version: 2 });
        expect(await eventsOf(taskId)).toEqual([
          {
            kind: 'ASSIGNEE',
            actorType: 'SYSTEM',
            actorId: null,
            before: { id: leaver, name: 'Leaver' },
            after: null,
          },
        ]);
      }
      const untouched: [string, string | null][] = [
        [web.tasks[1]!, editor],
        [web.tasks[2]!, null],
        // In the workspace but not in the project: not this migration's case.
        [ops.tasks[1]!, editor],
        [foreign.tasks[0]!, leaver],
        [foreign.tasks[1]!, inactive],
      ];
      for (const [taskId, assigneeId] of untouched) {
        expect(await stateOf(taskId)).toEqual({ assigneeId, version: 1 });
        expect(await eventsOf(taskId)).toEqual([]);
      }
    }
    // The JSON null the api writes, not an SQL NULL.
    expect(
      await stand.prisma.taskEvent.count({ where: { after: { equals: Prisma.JsonNull } } }),
    ).toBe(2);
  });

  it('keeps an edit it waited for: a reassigned task stays, an edited one is cleared', async () => {
    const { workspaceId, leaver, editor, everyone } = await setup();
    const web = await createProject(workspaceId, 'WEB', everyone, [leaver, leaver]);
    await removeTheOldWay(workspaceId, leaver);
    let migration: Promise<void> | undefined;

    await stand.prisma.$transaction(
      async (tx) => {
        const bump = { version: { increment: 1 } };
        await tx.task.update({
          where: { id: web.tasks[0]! },
          data: { assigneeId: editor, ...bump },
        });
        await tx.task.update({ where: { id: web.tasks[1]! }, data: { title: 'Edited', ...bump } });
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        migration = runMigration();
        await blockedBy(holder!.pid);
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    await migration;

    expect(await stateOf(web.tasks[0]!)).toEqual({ assigneeId: editor, version: 2 });
    expect(await eventsOf(web.tasks[0]!)).toEqual([]);
    expect(await stateOf(web.tasks[1]!)).toEqual({ assigneeId: null, version: 3 });
    expect(await eventsOf(web.tasks[1]!)).toHaveLength(1);
  });
});
