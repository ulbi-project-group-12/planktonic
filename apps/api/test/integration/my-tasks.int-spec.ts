// The "My work" task list across the projects of a workspace (UL-310): the membership filter in
// the query itself, the hidden DONE column, and the workspace-membership gate.
import { randomUUID } from 'node:crypto';
import { ListMyTasksResponseSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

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

/**
 * A workspace whose owner is the default author, plus the given extra members. `projects` maps a
 * key to the member ids of that project; every project gets the base board columns.
 */
async function fixture({
  memberIds = [],
  projects,
}: {
  memberIds?: string[];
  projects: Record<string, string[]>;
}) {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'OWNER' },
          ...memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })),
        ],
      },
    },
  });
  const ids: Record<string, string> = {};
  for (const [key, projectMemberIds] of Object.entries(projects)) {
    const project = await stand.prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key,
        name: `${key} project`,
        members: { create: projectMemberIds.map((userId) => ({ userId, role: 'MEMBER' })) },
        boardColumns: { create: [...BASE_BOARD_COLUMNS] },
      },
    });
    ids[key] = project.id;
  }
  return { slug, workspaceId: workspace.id, projectIds: ids };
}

async function createTask({
  projectId,
  number,
  assigneeId,
  category = 'TODO',
  title,
  dueAt,
}: {
  projectId: string;
  number: number;
  assigneeId: string | null;
  category?: 'TODO' | 'IN_PROGRESS' | 'DONE';
  title?: string;
  dueAt?: Date;
}) {
  const column = await stand.prisma.boardColumn.findFirstOrThrow({
    where: { projectId, category },
  });
  return stand.prisma.task.create({
    data: {
      projectId,
      number,
      title: title ?? `Task ${String(number)}`,
      authorId: DEFAULT_AUTHOR_ID,
      columnId: column.id,
      position: `a${String(number)}`,
      assigneeId,
      priority: 'HIGH',
      dueAt: dueAt ?? null,
    },
  });
}

async function listMyTasks(slug: string, userId: string): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/my-tasks`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

describe('GET /workspaces/:slug/my-tasks (UL-310)', () => {
  it('lists the open tasks assigned to the caller across their projects, grouped-ready', async () => {
    const { slug, projectIds } = await fixture({
      projects: { API: [DEFAULT_AUTHOR_ID], WEB: [DEFAULT_AUTHOR_ID] },
    });
    await createTask({
      projectId: projectIds.WEB!,
      number: 1,
      assigneeId: DEFAULT_AUTHOR_ID,
      title: 'Web one',
    });
    await createTask({
      projectId: projectIds.API!,
      number: 1,
      assigneeId: DEFAULT_AUTHOR_ID,
      title: 'Api one',
    });
    await createTask({
      projectId: projectIds.WEB!,
      number: 2,
      assigneeId: DEFAULT_AUTHOR_ID,
      title: 'Web done',
      category: 'DONE',
    });
    await createTask({
      projectId: projectIds.WEB!,
      number: 3,
      assigneeId: null,
      title: 'Unassigned',
    });
    const other = await createUser('Other');
    await createTask({
      projectId: projectIds.WEB!,
      number: 4,
      assigneeId: other,
      title: 'Not mine',
    });

    const response = await listMyTasks(slug, DEFAULT_AUTHOR_ID);
    expect(response.status).toBe(200);
    const tasks = ListMyTasksResponseSchema.parse(await response.json());
    // Ordered by project key, then number: API-1 before WEB-1.
    expect(tasks.map((task) => task.key)).toEqual(['API-1', 'WEB-1']);
    expect(tasks[0]).toMatchObject({
      title: 'Api one',
      status: 'TODO',
      priority: 'HIGH',
      project: { key: 'API', name: 'API project' },
    });
  });

  it('hides the tasks of a project the caller was removed from, even as a workspace admin', async () => {
    const admin = await createUser('Wsadmin');
    const { slug, workspaceId, projectIds } = await fixture({
      memberIds: [admin],
      projects: { WEB: [DEFAULT_AUTHOR_ID] },
    });
    // A workspace admin without the project membership: the upgrade happens after the fixture.
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId, userId: admin } },
      data: { role: 'ADMIN' },
    });
    await createTask({
      projectId: projectIds.WEB!,
      number: 1,
      assigneeId: admin,
      title: 'Admin task',
    });

    // The admin is not a project member: nothing of the project is theirs to see.
    let response = await listMyTasks(slug, admin);
    expect(ListMyTasksResponseSchema.parse(await response.json())).toEqual([]);

    // A project member sees their task — until the membership row is removed.
    await stand.prisma.projectMember.create({
      data: { projectId: projectIds.WEB!, userId: admin, role: 'MEMBER' },
    });
    response = await listMyTasks(slug, admin);
    expect(ListMyTasksResponseSchema.parse(await response.json())).toHaveLength(1);

    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: projectIds.WEB!, userId: admin } },
    });
    response = await listMyTasks(slug, admin);
    expect(ListMyTasksResponseSchema.parse(await response.json())).toEqual([]);
  });

  it('leaves out the tasks assigned to the caller in another workspace', async () => {
    const here = await fixture({ projects: { WEB: [DEFAULT_AUTHOR_ID] } });
    const elsewhere = await fixture({ projects: { WEB: [DEFAULT_AUTHOR_ID] } });
    await createTask({
      projectId: here.projectIds.WEB!,
      number: 1,
      assigneeId: DEFAULT_AUTHOR_ID,
      title: 'Here',
    });
    await createTask({
      projectId: elsewhere.projectIds.WEB!,
      number: 1,
      assigneeId: DEFAULT_AUTHOR_ID,
      title: 'Elsewhere',
    });

    for (const [slug, title] of [
      [here.slug, 'Here'],
      [elsewhere.slug, 'Elsewhere'],
    ] as const) {
      const response = await listMyTasks(slug, DEFAULT_AUTHOR_ID);
      const tasks = ListMyTasksResponseSchema.parse(await response.json());
      expect(tasks.map((task) => task.title)).toEqual([title]);
    }
  });

  it('refuses a deactivated member, even with a token from before', async () => {
    const member = await createUser('Leaver');
    const { slug, projectIds } = await fixture({
      memberIds: [member],
      projects: { WEB: [member] },
    });
    await createTask({ projectId: projectIds.WEB!, number: 1, assigneeId: member });
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/workspaces/${slug}/my-tasks`;
    const headers = { authorization: await authorization(app, member) };
    const before = await fetch(url, { headers });
    expect(ListMyTasksResponseSchema.parse(await before.json())).toHaveLength(1);

    // The memberships and the assignment stay: only the account is closed.
    await stand.prisma.user.update({
      where: { id: member },
      data: { deactivatedAt: new Date() },
    });

    const response = await fetch(url, { headers });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code: string }).code).toBe('auth.unauthorized');
  });

  it('answers 404 for a user outside the workspace', async () => {
    const outsider = await createUser('Outsider');
    const { slug } = await fixture({ projects: { WEB: [] } });
    const response = await listMyTasks(slug, outsider);
    expect(response.status).toBe(404);
    expect(((await response.json()) as { code: string }).code).toBe('workspace.not_found');
  });
});
