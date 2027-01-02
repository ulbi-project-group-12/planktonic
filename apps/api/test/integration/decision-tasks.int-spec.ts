// The tasks linked to a decision (UL-380) against a real Postgres: a task of the decision's own
// project is linked by its key, shown with its status, and named on the task card; nobody else
// learns anything of either side.
import { randomUUID } from 'node:crypto';
import {
  DECISION_TASKS_MAX,
  DecisionResponseSchema,
  HttpErrorResponse,
  ListDecisionsResponseSchema,
  ListTaskDecisionsResponseSchema,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(
  name: string,
  workspaceId: string,
  wsRole: 'ADMIN' | 'MEMBER',
  projectId?: string,
) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId, userId: user.id, role: wsRole },
  });
  if (projectId !== undefined) {
    await stand.prisma.projectMember.create({
      data: { projectId, userId: user.id, role: 'MEMBER' },
    });
  }
  return user;
}

/** A workspace with the projects WEB and OPS, the tasks WEB-1, WEB-2, OPS-1 and one decision. */
async function fixture() {
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({
    data: { name: slug, slug, members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } } },
  });
  const addProject = async (key: string) => {
    const project = await stand.prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key,
        name: key,
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      },
    });
    const column = await stand.prisma.boardColumn.create({
      data: { projectId: project.id, name: 'Doing', category: 'IN_PROGRESS', position: 'a0' },
    });
    return { ...project, columnId: column.id };
  };
  const web = await addProject('WEB');
  const ops = await addProject('OPS');
  const addTask = (project: { id: string; columnId: string }, number: number) =>
    stand.prisma.task.create({
      data: {
        projectId: project.id,
        number,
        title: `Task ${String(number)}`,
        authorId: DEFAULT_AUTHOR_ID,
        columnId: project.columnId,
        position: `a${String(number).padStart(3, '0')}1`,
      },
    });
  const task = await addTask(web, 1);
  await addTask(web, 2);
  await addTask(ops, 1);
  const addDecision = (title: string, createdAt?: Date) =>
    stand.prisma.decision.create({
      data: {
        projectId: web.id,
        title,
        body: 'why',
        authorId: DEFAULT_AUTHOR_ID,
        ...(createdAt ? { createdAt } : {}),
      },
    });
  const decision = await addDecision('Use PostgreSQL', new Date('2026-12-10T10:00:00.000Z'));
  return { workspace, web, ops, task, addTask, decision, addDecision };
}

async function request(
  method: 'GET' | 'PUT' | 'DELETE' | 'POST',
  path: string,
  userId = DEFAULT_AUTHOR_ID,
  body?: unknown,
  header?: string,
) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: header ?? (await authorization(app, userId)),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const decisionsUrl = (slug: string, key = 'WEB') => `/workspaces/${slug}/projects/${key}/decisions`;
const linkUrl = (slug: string, id: string, taskKey: string, key = 'WEB') =>
  `${decisionsUrl(slug, key)}/${id}/tasks/${taskKey}`;
const link = (slug: string, id: string, taskKey: string, userId?: string) =>
  request('PUT', linkUrl(slug, id, taskKey), userId);
const unlink = (slug: string, id: string, taskKey: string, userId?: string) =>
  request('DELETE', linkUrl(slug, id, taskKey), userId);
const taskDecisions = (slug: string, taskKey: string, userId?: string) =>
  request('GET', `/workspaces/${slug}/projects/WEB/tasks/${taskKey}/decisions`, userId);

async function answer(response: Response) {
  expect(response.status).toBe(200);
  return DecisionResponseSchema.parse(await response.json());
}

async function refusal(response: Response) {
  return [response.status, HttpErrorResponse.parse(await response.json()).code];
}

const linkCount = () => stand.prisma.decisionTask.count();

describe('the tasks of a decision (UL-380)', () => {
  it('links a task by key and lists it with its status, in the order of linking', async () => {
    const { workspace, decision } = await fixture();

    const first = await answer(await link(workspace.slug, decision.id, 'WEB-2'));
    expect(first.tasks).toEqual([{ key: 'WEB-2', title: 'Task 2', status: 'IN_PROGRESS' }]);
    const second = await answer(await link(workspace.slug, decision.id, 'WEB-1'));
    expect(second.tasks.map((task) => task.key)).toEqual(['WEB-2', 'WEB-1']);

    const list = await request('GET', decisionsUrl(workspace.slug));
    expect(ListDecisionsResponseSchema.parse(await list.json())).toEqual([second]);
    const one = await request('GET', `${decisionsUrl(workspace.slug)}/${decision.id}`);
    expect(await answer(one)).toEqual(second);
  });

  it('keeps one row of a pair linked twice, also at once, and unlinks twice', async () => {
    const { workspace, decision } = await fixture();

    const both = await Promise.all([
      link(workspace.slug, decision.id, 'WEB-1'),
      link(workspace.slug, decision.id, 'WEB-1'),
    ]);
    expect(both.map((response) => response.status)).toEqual([200, 200]);
    await answer(await link(workspace.slug, decision.id, 'WEB-1'));
    expect(await linkCount()).toBe(1);

    expect((await answer(await unlink(workspace.slug, decision.id, 'WEB-1'))).tasks).toEqual([]);
    expect((await answer(await unlink(workspace.slug, decision.id, 'WEB-1'))).tasks).toEqual([]);
    expect(await linkCount()).toBe(0);
  });

  it('answers a key of another project and an unknown number alike, and changes nothing', async () => {
    const { workspace, decision } = await fixture();

    for (const taskKey of ['OPS-1', 'WEB-99', 'WEB-99999999999']) {
      for (const change of [link, unlink]) {
        expect(await refusal(await change(workspace.slug, decision.id, taskKey))).toEqual([
          404,
          'task.not_found',
        ]);
      }
    }
    expect(await linkCount()).toBe(0);
  });

  it('does not link to a decision of another project', async () => {
    const { workspace, decision } = await fixture();
    const response = await request('PUT', linkUrl(workspace.slug, decision.id, 'OPS-1', 'OPS'));
    expect(await refusal(response)).toEqual([404, 'decision.not_found']);
    expect(await linkCount()).toBe(0);
  });

  it('refuses a workspace admin outside the project, both ways of reading too', async () => {
    const { workspace, decision } = await fixture();
    const admin = await createUser('admin', workspace.id, 'ADMIN');
    await answer(await link(workspace.slug, decision.id, 'WEB-1'));

    for (const change of [link, unlink]) {
      const response = await change(workspace.slug, decision.id, 'WEB-1', admin.id);
      expect(await refusal(response)).toEqual([403, 'decision.write_forbidden']);
    }
    const card = await taskDecisions(workspace.slug, 'WEB-1', admin.id);
    const body = await card.text();
    expect(card.status).toBe(403);
    expect(body).not.toContain('Use PostgreSQL');
    expect(await linkCount()).toBe(1);
  });

  it('shows a removed project member nothing of either side', async () => {
    const { workspace, web, decision } = await fixture();
    const member = await createUser('member', workspace.id, 'MEMBER', web.id);
    await answer(await link(workspace.slug, decision.id, 'WEB-1', member.id));
    await stand.prisma.projectMember.deleteMany({ where: { userId: member.id } });

    for (const response of [
      await link(workspace.slug, decision.id, 'WEB-2', member.id),
      await unlink(workspace.slug, decision.id, 'WEB-1', member.id),
      await request('GET', decisionsUrl(workspace.slug), member.id),
      await taskDecisions(workspace.slug, 'WEB-1', member.id),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).not.toMatch(/Use PostgreSQL|Task 1/);
    }
    expect(await linkCount()).toBe(1);
  });

  it('lists the decisions of a task on its card, newest first, with the replaced mark', async () => {
    const { workspace, decision, addDecision } = await fixture();
    const newer = await addDecision('Use pgvector', new Date('2026-12-11T10:00:00.000Z'));
    await stand.prisma.decision.update({
      where: { id: decision.id },
      data: { status: 'SUPERSEDED' },
    });
    await answer(await link(workspace.slug, newer.id, 'WEB-1'));
    // A replaced decision stays linkable: it is the history of the task.
    await answer(await link(workspace.slug, decision.id, 'WEB-1'));

    const card = await taskDecisions(workspace.slug, 'WEB-1');
    expect(ListTaskDecisionsResponseSchema.parse(await card.json())).toEqual([
      { id: newer.id, title: 'Use pgvector', status: 'ACCEPTED' },
      { id: decision.id, title: 'Use PostgreSQL', status: 'SUPERSEDED' },
    ]);
    expect(await (await taskDecisions(workspace.slug, 'WEB-2')).json()).toEqual([]);
    for (const taskKey of ['OPS-1', 'WEB-99']) {
      expect(await refusal(await taskDecisions(workspace.slug, taskKey))).toEqual([
        404,
        'task.not_found',
      ]);
    }
  });

  it('takes the links with a deleted task', async () => {
    const { workspace, task, decision } = await fixture();
    await answer(await link(workspace.slug, decision.id, 'WEB-1'));
    await stand.prisma.task.delete({ where: { id: task.id } });
    expect(await linkCount()).toBe(0);
  });

  /** The decision with one place left: 49 of its tasks are linked. */
  async function almostFull() {
    const made = await fixture();
    for (let number = 3; number <= DECISION_TASKS_MAX + 1; number += 1) {
      const task = await made.addTask(made.web, number);
      await stand.prisma.decisionTask.create({
        data: { decisionId: made.decision.id, taskId: task.id, createdById: DEFAULT_AUTHOR_ID },
      });
    }
    return made;
  }

  it('takes the 50th task and refuses the 51st, but not a linked one again', async () => {
    const { workspace, decision } = await almostFull();

    expect((await answer(await link(workspace.slug, decision.id, 'WEB-1'))).tasks).toHaveLength(
      DECISION_TASKS_MAX,
    );
    expect(await refusal(await link(workspace.slug, decision.id, 'WEB-2'))).toEqual([
      409,
      'decision.too_many_tasks',
    ]);
    await answer(await link(workspace.slug, decision.id, 'WEB-1'));
    expect(await linkCount()).toBe(DECISION_TASKS_MAX);
  });

  it('puts a later link last, also after one stamped by a later clock', async () => {
    const { workspace, decision } = await fixture();
    await answer(await link(workspace.slug, decision.id, 'WEB-2'));
    // As of a transaction that began before the one in the table did, and inserts after it.
    await stand.prisma.decisionTask.updateMany({
      data: { createdAt: new Date(Date.now() + 60 * 60 * 1000) },
    });

    const linked = await answer(await link(workspace.slug, decision.id, 'WEB-1'));

    expect(linked.tasks.map((task) => task.key)).toEqual(['WEB-2', 'WEB-1']);
  });

  describe('two writers at once', () => {
    /** Runs `change` in a transaction of its own and commits only once `send` waits for it. */
    async function whileHeld(
      change: (tx: Prisma.TransactionClient) => Promise<unknown>,
      send: () => Promise<Response>,
    ): Promise<Response> {
      let sent: Promise<Response> | undefined;
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await change(tx);
          sent = send();
          await waitFor(async () => {
            if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
              throw new Error('The request does not wait for the held rows yet');
            }
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      return sent!;
    }

    it('waits for a link in flight before counting the last place (CI: lock)', async () => {
      const { workspace, decision } = await almostFull();
      const header = await authorization(stand.apps[0]!);
      const last = await stand.prisma.task.findFirstOrThrow({
        where: { number: 1, project: { key: 'WEB', workspaceId: workspace.id } },
      });

      const response = await whileHeld(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM decisions WHERE id = ${decision.id}::uuid FOR NO KEY UPDATE`;
          await tx.decisionTask.create({
            data: { decisionId: decision.id, taskId: last.id, createdById: DEFAULT_AUTHOR_ID },
          });
        },
        () =>
          request(
            'PUT',
            linkUrl(workspace.slug, decision.id, 'WEB-2'),
            DEFAULT_AUTHOR_ID,
            undefined,
            header,
          ),
      );

      expect(await refusal(response)).toEqual([409, 'decision.too_many_tasks']);
    });

    it('refuses a member whose removal commits under the link (CI: lock)', async () => {
      const { workspace, web, decision } = await fixture();
      const member = await createUser('member', workspace.id, 'MEMBER', web.id);
      const header = await authorization(stand.apps[0]!, member.id);

      const response = await whileHeld(
        (tx) => tx.projectMember.deleteMany({ where: { userId: member.id } }),
        () =>
          request(
            'PUT',
            linkUrl(workspace.slug, decision.id, 'WEB-1'),
            member.id,
            undefined,
            header,
          ),
      );

      expect(await refusal(response)).toEqual([403, 'decision.write_forbidden']);
      expect(await linkCount()).toBe(0);
    });
  });
});
