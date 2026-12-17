// Adding workspace members to a project (UL-570): access, races and realtime.
import { randomUUIDv7 } from 'node:crypto';
import {
  AddProjectMemberResponseSchema,
  ChannelResponseSchema,
  CreateChannelRequestSchema,
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  ListChannelsResponseSchema,
  ListProjectsResponseSchema,
  ListTasksResponseSchema,
  PROJECT_ADDED_EVENT,
  ProjectAddedEvent,
  ProjectResponseSchema,
  TaskResponseSchema,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { ChannelType, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { recordEvents } from './support/events.js';
import { LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const [one, two] = [() => stand.apps[0]!, () => stand.apps[1]!];

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUIDv7().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
}

async function api(
  userId: string | null,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {},
): Promise<Response> {
  const app = stand.apps[0]!;
  const method = init.method ?? ('body' in init ? 'POST' : 'GET');
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(userId ? { authorization: await authorization(app, userId) } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function setup() {
  const member = await createUser('project-member');
  const wsMember = await createUser('workspace-member');
  const wsAdmin = await createUser('workspace-admin');
  const outsider = await createUser('outsider');
  const deactivated = await createUser('deactivated');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: wsMember.id, role: WsRole.MEMBER },
          { userId: wsAdmin.id, role: WsRole.ADMIN },
          { userId: deactivated.id, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  await stand.prisma.user.update({
    where: { id: deactivated.id },
    data: { deactivatedAt: new Date() },
  });
  return { workspace, member, wsMember, wsAdmin, outsider, deactivated };
}

async function createProject(
  userId: string,
  key: string,
  name: string,
): Promise<{ id: string; key: string }> {
  const response = await api(userId, '/workspaces/team/projects', {
    body: CreateProjectRequestSchema.parse({ key, name }),
  });
  expect(response.status).toBe(201);
  const project = ProjectResponseSchema.parse(await response.json());
  return { id: project.id, key: project.key };
}

async function createChannel(
  userId: string,
  projectKey: string,
  body: { name: string; type: 'PUBLIC' | 'PRIVATE' },
): Promise<{ id: string; type: ChannelType }> {
  const response = await api(userId, `/workspaces/team/projects/${projectKey}/channels`, {
    body: CreateChannelRequestSchema.parse(body),
  });
  expect(response.status).toBe(201);
  return ChannelResponseSchema.parse(await response.json());
}

async function createTask(
  userId: string,
  projectKey: string,
  title: string,
): Promise<{ key: string; id: string }> {
  const response = await api(userId, `/workspaces/team/projects/${projectKey}/tasks`, {
    body: CreateTaskRequestSchema.parse({ title, description: '' }),
  });
  expect(response.status).toBe(201);
  const task = TaskResponseSchema.parse(await response.json());
  return { key: task.key, id: task.id };
}

async function postMessage(userId: string, channelId: string, body: string): Promise<void> {
  const response = await api(userId, `/channels/${channelId}/messages`, {
    body: { clientMsgId: randomUUIDv7(), body },
  });
  expect(response.status).toBe(201);
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { code: string };
  return body.code;
}

async function noEvent(targetUserId: string, during: () => Promise<void>): Promise<void> {
  const targetSocket = await stand.connect(one(), `target-${randomUUIDv7().slice(0, 6)}`, {
    as: targetUserId,
  });
  const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);
  await during();
  // Wait for the full event timeout: if a project:added were sent, waitForCount(1) would resolve.
  await expect(received.waitForCount(1, WAIT.timeout)).rejects.toThrow();
  expect(received.events).toHaveLength(0);
}

describe('POST /workspaces/:slug/projects/:key/members (UL-570)', () => {
  it('adds an active workspace member as MEMBER and lets them read open channels and tasks', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const openChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const closedChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Closed',
      type: 'PRIVATE',
    });
    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'First task');
    await postMessage(DEFAULT_AUTHOR_ID, openChannel.id, 'hello');

    const beforeList = await api(wsMember.id, '/workspaces/team/projects');
    expect(beforeList.status).toBe(200);
    expect(ListProjectsResponseSchema.parse(await beforeList.json())).toEqual([]);

    const add = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: wsMember.id },
    });
    expect(add.status).toBe(201);
    const member = AddProjectMemberResponseSchema.parse(await add.json());
    expect(member).toEqual({
      userId: wsMember.id.toLowerCase(),
      name: 'workspace-member',
      avatarUrl: null,
      role: 'MEMBER',
    });

    const afterList = await api(wsMember.id, '/workspaces/team/projects');
    expect(afterList.status).toBe(200);
    const projects = ListProjectsResponseSchema.parse(await afterList.json());
    expect(projects).toHaveLength(1);
    expect(projects[0]?.key).toBe('WEB');

    const openHistory = await api(wsMember.id, `/channels/${openChannel.id}/messages`);
    expect(openHistory.status).toBe(200);

    const channelList = await api(wsMember.id, `/workspaces/team/projects/${project.key}/channels`);
    expect(channelList.status).toBe(200);
    const channels = ListChannelsResponseSchema.parse(await channelList.json());
    expect(channels.map((channel) => channel.id)).toContain(openChannel.id);
    expect(channels.map((channel) => channel.id)).not.toContain(closedChannel.id);

    const closedHistory = await api(wsMember.id, `/channels/${closedChannel.id}/messages`);
    expect(closedHistory.status).toBe(404);

    const tasks = await api(wsMember.id, `/workspaces/team/projects/${project.key}/tasks`);
    expect(tasks.status).toBe(200);
    const taskList = ListTasksResponseSchema.parse(await tasks.json());
    expect(taskList.map((t) => t.key)).toContain(task.key);
  });

  it('delivers project:added to the target on another instance', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
    const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    const add = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: wsMember.id },
    });
    expect(add.status).toBe(201);

    const event = await received.waitForCount(1);
    expect(event[0]).toEqual({ workspaceSlug: 'team', projectKey: 'WEB' });
  });

  it('lets a workspace OWNER/ADMIN add themselves as MEMBER when they are not a project member', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    const targetSocket = await stand.connect(one(), 'target@1', { as: DEFAULT_AUTHOR_ID });
    const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    const add = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: DEFAULT_AUTHOR_ID },
    });
    expect(add.status).toBe(201);
    const member = AddProjectMemberResponseSchema.parse(await add.json());
    expect(member.userId).toBe(DEFAULT_AUTHOR_ID.toLowerCase());
    expect(member.role).toBe('MEMBER');
    expect(member.avatarUrl).toBeNull();
    expect(typeof member.name).toBe('string');

    const event = await received.waitForCount(1);
    expect(event[0]).toEqual({ workspaceSlug: 'team', projectKey: 'WEB' });
  });

  it('returns 409 when a project ADMIN tries to add themselves again', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');

    const first = await api(wsAdmin.id, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: wsAdmin.id },
    });
    expect(first.status).toBe(409);
    expect(await errorCode(first)).toBe('project.already_member');
  });

  it('refuses a regular project member with 403 and emits no event', async () => {
    const { member, wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const addMember = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members`,
      {
        body: { userId: member.id },
      },
    );
    expect(addMember.status).toBe(201);

    await noEvent(wsMember.id, async () => {
      const response = await api(member.id, `/workspaces/team/projects/${project.key}/members`, {
        body: { userId: wsMember.id },
      });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('project.member_add_forbidden');
    });
  });

  it('hides the project from a workspace outsider and a missing project alike with 404 and emits no event', async () => {
    const { outsider, wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    await noEvent(wsMember.id, async () => {
      const missingProject = await api(outsider.id, '/workspaces/team/projects/MISS/members', {
        body: { userId: wsMember.id },
      });
      expect(missingProject.status).toBe(404);
      expect(await errorCode(missingProject)).toBe('project.not_found');

      const realProject = await api(
        outsider.id,
        `/workspaces/team/projects/${project.key}/members`,
        {
          body: { userId: wsMember.id },
        },
      );
      expect(realProject.status).toBe(404);
      expect(await errorCode(realProject)).toBe('project.not_found');
    });
  });

  it('returns 401 without a token', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const response = await api(null, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: DEFAULT_AUTHOR_ID },
    });
    expect(response.status).toBe(401);
  });

  it('refuses a target outside the workspace or deactivated with 404 workspace.member_not_found and emits no event', async () => {
    const { outsider, deactivated } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    await noEvent(outsider.id, async () => {
      const outside = await api(
        DEFAULT_AUTHOR_ID,
        `/workspaces/team/projects/${project.key}/members`,
        {
          body: { userId: outsider.id },
        },
      );
      expect(outside.status).toBe(404);
      expect(await errorCode(outside)).toBe('workspace.member_not_found');
    });

    // A deactivated user cannot open a socket, so we only check the HTTP refusal here.
    const inactive = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members`,
      {
        body: { userId: deactivated.id },
      },
    );
    expect(inactive.status).toBe(404);
    expect(await errorCode(inactive)).toBe('workspace.member_not_found');
  });

  it('returns 409 on a repeated add and does not emit a second event', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const targetSocket = await stand.connect(one(), 'target@1', { as: wsMember.id });
    const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    const first = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: wsMember.id },
    });
    expect(first.status).toBe(201);
    await received.waitForCount(1);

    const second = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members`,
      {
        body: { userId: wsMember.id },
      },
    );
    expect(second.status).toBe(409);
    expect(await errorCode(second)).toBe('project.already_member');

    expect(received.events).toHaveLength(1);
  });

  it('handles concurrent adds as one success and one 409 and emits exactly one event', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const targetSocket = await stand.connect(one(), 'target@1', { as: wsMember.id });
    const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    const [a, b] = await Promise.all([
      api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
        body: { userId: wsMember.id },
      }),
      api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
        body: { userId: wsMember.id },
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);

    await received.waitForCount(1);
    const members = await stand.prisma.projectMember.count({
      where: { projectId: project.id, userId: wsMember.id },
    });
    expect(members).toBe(1);
    expect(received.events).toHaveLength(1);
  });

  it('refuses to add when the target is removed from the workspace while the request is blocked on FOR SHARE', async () => {
    const { workspace, wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const targetSocket = await stand.connect(one(), 'target@1', { as: wsMember.id });
    const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);

    let postPromise: Promise<Response> | null = null;

    const lockAndDelete = stand.prisma.$transaction(
      async (tx) => {
        // Hold an exclusive lock on the target's workspace membership and remember this
        // backend's pid. The POST transaction will block on this row when it reaches its own
        // FOR SHARE on workspace_members.
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM workspace_members
          WHERE workspace_id = ${workspace.id}::uuid AND user_id = ${wsMember.id}::uuid
          FOR UPDATE
        `;

        // Start POST only after the lock is held so it is guaranteed to queue behind it.
        postPromise = api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/members`, {
          body: { userId: wsMember.id },
        });

        // Wait until PostgreSQL reports that some other backend is blocked by our lock.
        await waitFor(async () => {
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
          expect(blocked?.waiting).toBe(true);
        });

        // Removing the membership and committing releases the lock. POST then re-checks
        // the (now missing) membership and refuses with workspace.member_not_found.
        await tx.workspaceMember.deleteMany({
          where: { workspaceId: workspace.id, userId: wsMember.id },
        });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    await lockAndDelete;
    const response = await postPromise!;
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('workspace.member_not_found');

    const members = await stand.prisma.projectMember.count({
      where: { projectId: project.id, userId: wsMember.id },
    });
    expect(members).toBe(0);

    await expect(received.waitForCount(1, WAIT.timeout)).rejects.toThrow();
    expect(received.events).toHaveLength(0);
  });
});
