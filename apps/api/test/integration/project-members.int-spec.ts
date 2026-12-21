// Adding workspace members to a project (UL-570): access, races and realtime.
import { randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  AddProjectMemberResponseSchema,
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  ChannelChangedEvent,
  ChannelInviteResponseSchema,
  ChannelRemovedEvent,
  ChannelResponseSchema,
  CreateChannelInviteRequestSchema,
  CreateChannelRequestSchema,
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  ListChannelsResponseSchema,
  ListProjectMembersResponseSchema,
  ListProjectsResponseSchema,
  ListTasksResponseSchema,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectAddedEvent,
  ProjectChangedEvent,
  ProjectDetailsResponseSchema,
  ProjectMemberSchema,
  ProjectRemovedEvent,
  ProjectResponseSchema,
  TASK_UPDATED_EVENT,
  TaskResponseSchema,
  TaskUpdatedEvent,
  UpdateChannelRequestSchema,
} from '@app/contracts';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelType, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { recordEvents } from './support/events.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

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

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
}

/** Every request a test started through `api`. */
const started: Promise<Response>[] = [];

// Some tests start a request inside a transaction and await it after the commit. When the
// transaction fails they never get there, and the request must not run on into the next test.
afterEach(async () => {
  await Promise.allSettled(started.splice(0));
});

function api(userId: string | null, path: string, init: RequestOptions = {}): Promise<Response> {
  const response = send(userId, path, init);
  started.push(response);
  return response;
}

async function send(userId: string | null, path: string, init: RequestOptions): Promise<Response> {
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

async function postMessageOn(
  app: INestApplication,
  userId: string,
  channelId: string,
  body: string,
): Promise<MessageResponse> {
  const response = await fetch(`${await app.getUrl()}/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ clientMsgId: randomUUIDv7(), body }),
  });
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function inviteToChannel(
  userId: string,
  channelId: string,
  recipientId: string,
): Promise<{ id: string }> {
  const response = await api(userId, `/workspaces/team/channels/${channelId}/invites`, {
    body: CreateChannelInviteRequestSchema.parse({ recipientId }),
  });
  expect(response.status).toBe(201);
  return ChannelInviteResponseSchema.parse(await response.json());
}

async function acceptChannelInvite(
  userId: string,
  channelId: string,
  inviteId: string,
): Promise<{ id: string }> {
  const response = await api(
    userId,
    `/workspaces/team/channels/${channelId}/invites/${inviteId}/accept`,
    { method: 'POST' },
  );
  expect(response.status).toBe(200);
  return ChannelResponseSchema.parse(await response.json());
}

async function archiveChannel(userId: string, channelId: string): Promise<void> {
  const response = await api(userId, `/workspaces/team/channels/${channelId}`, {
    method: 'PATCH',
    body: UpdateChannelRequestSchema.parse({ archived: true }),
  });
  expect(response.status).toBe(200);
}

async function addProjectMember(
  actorId: string,
  projectKey: string,
  userId: string,
): Promise<void> {
  const response = await api(actorId, `/workspaces/team/projects/${projectKey}/members`, {
    body: { userId },
  });
  expect(response.status).toBe(201);
}

async function removeProjectMember(
  actorId: string,
  projectKey: string,
  targetUserId: string,
): Promise<Response> {
  return api(actorId, `/workspaces/team/projects/${projectKey}/members/${targetUserId}`, {
    method: 'DELETE',
  });
}

async function changeProjectMemberRole(
  actorId: string,
  projectKey: string,
  targetUserId: string,
  role: 'ADMIN' | 'MEMBER',
): Promise<Response> {
  return api(actorId, `/workspaces/team/projects/${projectKey}/members/${targetUserId}/role`, {
    method: 'PATCH',
    body: { role },
  });
}

async function addProjectAdmin(actorId: string, projectKey: string, userId: string): Promise<void> {
  await addProjectMember(actorId, projectKey, userId);
  const promoted = await changeProjectMemberRole(actorId, projectKey, userId, 'ADMIN');
  expect(promoted.status).toBe(200);
}
async function leaveProject(userId: string, projectKey: string): Promise<Response> {
  return api(userId, `/workspaces/team/projects/${projectKey}/leave`, { method: 'POST' });
}

async function getProjectDetails(userId: string, projectKey: string) {
  const response = await api(userId, `/workspaces/team/projects/${projectKey}`);
  expect(response.status).toBe(200);
  return ProjectDetailsResponseSchema.parse(await response.json());
}

async function getProjectMembers(userId: string, projectKey: string) {
  const response = await api(userId, `/workspaces/team/projects/${projectKey}/members`);
  expect(response.status).toBe(200);
  return ListProjectMembersResponseSchema.parse(await response.json());
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { code: string };
  return body.code;
}

async function noEvent(
  targetUserId: string,
  event: string,
  during: () => Promise<void>,
): Promise<void> {
  const targetSocket = await stand.connect(one(), `target-${randomUUIDv7().slice(0, 6)}`, {
    as: targetUserId,
  });
  // Record the raw payload: a schema error must not be mistaken for "no event".
  // The absence is proven only by the timeout, and any event (even malformed) makes the test fail.
  const received = recordEvents(targetSocket, event, (payload) => payload);
  await during();
  // Wait for the full event timeout: if the event were sent, waitForCount(1) would resolve.
  await expect(received.waitForCount(1, WAIT.timeout)).rejects.toThrow();
  expect(received.events).toHaveLength(0);
}

function publishControlMessage(app: INestApplication, userId: string): MessageResponse {
  const message = MessageResponse.parse({
    id: randomUUIDv7(),
    seq: '1',
    channelId: randomUUIDv7(),
    authorId: DEFAULT_AUTHOR_ID,
    clientMsgId: randomUUIDv7(),
    body: `control-${randomUUIDv7()}`,
    createdAt: new Date().toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  });
  app.get(RealtimePublisher).publish(userRoom(userId), MESSAGE_NEW_EVENT, { message });
  return message;
}

async function assertNoLaterMessages(
  targetUserId: string,
  publicChannelId: string,
  mutate: () => Promise<unknown>,
  posterId = DEFAULT_AUTHOR_ID,
): Promise<void> {
  const targetSocket = await stand.connect(two(), 'target@2', { as: targetUserId });
  const events = recordEvents(targetSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

  // The poster keeps access: their socket proves that both instances really deliver the messages.
  const readerSocket = await stand.connect(two(), 'reader@2', { as: posterId });
  const readerEvents = recordEvents(readerSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

  const before = await postMessageOn(one(), posterId, publicChannelId, 'before');
  await events.waitForCount(1);
  expect(events.events).toEqual([{ message: before }]);

  await mutate();

  const afterOne = await postMessageOn(one(), posterId, publicChannelId, 'after on one');
  const afterTwo = await postMessageOn(two(), posterId, publicChannelId, 'after on two');
  await readerEvents.waitForCount(3);
  expect(readerEvents.events.map(({ message }) => message.id).sort()).toEqual(
    [before.id, afterOne.id, afterTwo.id].sort(),
  );

  const controlOne = publishControlMessage(one(), targetUserId);
  await events.waitForCount(2);
  expect(events.events).toEqual([{ message: before }, { message: controlOne }]);

  const controlTwo = publishControlMessage(two(), targetUserId);
  await events.waitForCount(3);
  expect(events.events).toEqual([
    { message: before },
    { message: controlOne },
    { message: controlTwo },
  ]);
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
    expect(event[0]).toEqual({
      workspaceSlug: 'team',
      projectKey: 'WEB',
      addedAt: expect.any(String) as string,
    });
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
    expect(event[0]).toEqual({
      workspaceSlug: 'team',
      projectKey: 'WEB',
      addedAt: expect.any(String) as string,
    });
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

    await noEvent(wsMember.id, PROJECT_ADDED_EVENT, async () => {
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

    await noEvent(wsMember.id, PROJECT_ADDED_EVENT, async () => {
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

    await noEvent(outsider.id, PROJECT_ADDED_EVENT, async () => {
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

  it(
    'refuses to add when the target is removed from the workspace while the request is blocked on FOR SHARE',
    async () => {
      const { workspace, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      const targetSocket = await stand.connect(one(), 'target@1', { as: wsMember.id });
      const received = recordEvents(targetSocket, PROJECT_ADDED_EVENT);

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
    },
    caseTimeout(2),
  );
});

describe('DELETE /workspaces/:slug/projects/:key/members/:userId (UL-571)', () => {
  it('removes a project member, their PUBLIC channel membership and their assignment', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    // The target creates the PUBLIC channel themselves, so a real ChannelMember row exists.
    const publicChannel = await createChannel(wsMember.id, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const beforeMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: publicChannel.id, userId: wsMember.id } },
    });
    expect(beforeMembership).not.toBeNull();

    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
    await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
      method: 'PATCH',
      body: { version: 1, assigneeId: wsMember.id },
    });

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const projectMembership = await stand.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: wsMember.id } },
    });
    expect(projectMembership).toBeNull();

    const channelMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: publicChannel.id, userId: wsMember.id } },
    });
    expect(channelMembership).toBeNull();

    const card = TaskResponseSchema.parse(
      await (
        await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`)
      ).json(),
    );
    expect(card.assignee).toBeNull();
    expect(card.version).toBe(3);

    const events = await stand.prisma.taskEvent.findMany({
      where: { taskId: task.id },
      orderBy: { id: 'asc' },
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ kind: 'ASSIGNEE', after: null });

    const history = await api(wsMember.id, `/channels/${publicChannel.id}/messages`);
    expect(history.status).toBe(404);
  });

  it('removes a real ChannelMember from an archived PUBLIC channel', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const channel = await createChannel(wsMember.id, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    await archiveChannel(wsMember.id, channel.id);

    const beforeMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: channel.id, userId: wsMember.id } },
    });
    expect(beforeMembership).not.toBeNull();

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const afterMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: channel.id, userId: wsMember.id } },
    });
    expect(afterMembership).toBeNull();

    const archived = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(archived.archivedAt).not.toBeNull();
  });

  it('archives an active PRIVATE channel when the removed member was its only admin and reader', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const privateChannel = await createChannel(wsMember.id, project.key, {
      name: 'Solo',
      type: 'PRIVATE',
    });

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: privateChannel.id },
    });
    expect(channel.archivedAt).not.toBeNull();

    const admin = await stand.prisma.channelMember.findFirst({
      where: { channelId: privateChannel.id, role: 'ADMIN' },
    });
    expect(admin).toBeNull();
  });

  it('hands over a PRIVATE channel to a remaining member on removal', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(wsAdmin.id, project.key, {
      name: 'Admin room',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, DEFAULT_AUTHOR_ID);
    await acceptChannelInvite(DEFAULT_AUTHOR_ID, privateChannel.id, invite.id);

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsAdmin.id);
    expect(removed.status).toBe(204);

    const admin = await stand.prisma.channelMember.findFirst({
      where: { channelId: privateChannel.id, role: 'ADMIN' },
    });
    expect(admin?.userId).toBe(DEFAULT_AUTHOR_ID.toLowerCase());

    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: privateChannel.id },
    });
    expect(channel.archivedAt).toBeNull();
  });

  it('deletes ChannelInvites created by or for the target and preserves unrelated invites', async () => {
    const { wsAdmin, wsMember, member } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, wsMember.id);
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    await addProjectMember(wsAdmin.id, project.key, member.id);

    // Channel where target is the creator of an invite.
    const creatorChannel = await createChannel(wsMember.id, project.key, {
      name: 'Creator',
      type: 'PRIVATE',
    });
    const creatorInvite = await inviteToChannel(wsMember.id, creatorChannel.id, DEFAULT_AUTHOR_ID);

    // Channel where target is the recipient of an invite.
    const recipientChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Recipient',
      type: 'PRIVATE',
    });
    const recipientInvite = await inviteToChannel(
      DEFAULT_AUTHOR_ID,
      recipientChannel.id,
      wsMember.id,
    );

    // Channel with an invite that neither involves the target.
    const otherChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Other',
      type: 'PRIVATE',
    });
    const otherInvite = await inviteToChannel(DEFAULT_AUTHOR_ID, otherChannel.id, member.id);

    const removed = await removeProjectMember(wsAdmin.id, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const invites = await stand.prisma.channelInvite.findMany({
      where: {
        id: {
          in: [creatorInvite.id, recipientInvite.id, otherInvite.id],
        },
      },
    });
    expect(invites.map((invite) => invite.id)).toEqual([otherInvite.id]);
  });

  it('does not restore a previous PRIVATE membership when the target is re-added', async () => {
    const { wsAdmin, wsMember } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, wsMember.id);
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Secret',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(DEFAULT_AUTHOR_ID, privateChannel.id, wsMember.id);
    await acceptChannelInvite(wsMember.id, privateChannel.id, invite.id);

    const first = await removeProjectMember(wsAdmin.id, project.key, wsMember.id);
    expect(first.status).toBe(204);

    const second = await api(wsAdmin.id, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: wsMember.id },
    });
    expect(second.status).toBe(201);

    const membership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: privateChannel.id, userId: wsMember.id } },
    });
    expect(membership).toBeNull();

    const channelList = await api(wsMember.id, `/workspaces/team/projects/${project.key}/channels`);
    expect(channelList.status).toBe(200);
    const channels = ListChannelsResponseSchema.parse(await channelList.json());
    expect(channels.map((channel) => channel.id)).not.toContain(privateChannel.id);

    const detail = await api(wsMember.id, `/workspaces/team/channels/${privateChannel.id}`);
    expect(detail.status).toBe(404);
  });

  it('returns the exact channel:removed payload without exposing an unread PRIVATE channel', async () => {
    const { wsAdmin, wsMember, member } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, wsMember.id);
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    await addProjectMember(wsAdmin.id, project.key, member.id);

    const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const readablePrivate = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Readable',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(DEFAULT_AUTHOR_ID, readablePrivate.id, wsMember.id);
    await acceptChannelInvite(wsMember.id, readablePrivate.id, invite.id);
    const unreadPrivate = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Unread',
      type: 'PRIVATE',
    });
    await inviteToChannel(DEFAULT_AUTHOR_ID, unreadPrivate.id, member.id);

    const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
    const removedEvents = recordEvents(
      targetSocket,
      CHANNEL_REMOVED_EVENT,
      ChannelRemovedEvent.parse,
    );

    const removed = await removeProjectMember(wsAdmin.id, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const events = await removedEvents.waitForCount(1);
    const ids = events[0]!.channelIds.sort();
    expect(ids).toEqual([publicChannel.id, readablePrivate.id].sort());
    expect(ids).not.toContain(unreadPrivate.id);
  });

  it(
    'stops delivering message:new from both instances after removal, proven by control events',
    async () => {
      const { wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
        name: 'Open',
        type: 'PUBLIC',
      });

      await assertNoLaterMessages(wsMember.id, publicChannel.id, async () => {
        const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
        expect(removed.status).toBe(204);
      });
    },
    caseTimeout(4),
  );

  it(
    'stops delivering message:new from a PRIVATE channel after removal, proven by control events',
    async () => {
      const { wsAdmin, wsMember } = await setup();
      const project = await createProject(wsAdmin.id, 'WEB', 'Website');
      await addProjectMember(wsAdmin.id, project.key, wsMember.id);
      const privateChannel = await createChannel(wsAdmin.id, project.key, {
        name: 'Secret',
        type: 'PRIVATE',
      });
      const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, wsMember.id);
      await acceptChannelInvite(wsMember.id, privateChannel.id, invite.id);

      await assertNoLaterMessages(
        wsMember.id,
        privateChannel.id,
        async () => {
          const removed = await removeProjectMember(wsAdmin.id, project.key, wsMember.id);
          expect(removed.status).toBe(204);
        },
        wsAdmin.id,
      );
    },
    caseTimeout(4),
  );

  it('delivers project:removed and channel:changed to the successor on another instance', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(wsAdmin.id, project.key, {
      name: 'Admin room',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, DEFAULT_AUTHOR_ID);
    await acceptChannelInvite(DEFAULT_AUTHOR_ID, privateChannel.id, invite.id);

    const targetSocket = await stand.connect(two(), 'target@2', { as: DEFAULT_AUTHOR_ID });
    const changedEvents = recordEvents(
      targetSocket,
      CHANNEL_CHANGED_EVENT,
      ChannelChangedEvent.parse,
    );

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsAdmin.id);
    expect(removed.status).toBe(204);

    const event = (await changedEvents.waitForCount(1))[0]!;
    expect(event).toEqual({ workspaceSlug: 'team', channelId: privateChannel.id });
  });

  it('delivers the exact project:removed payload to the removed member on another instance', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(wsAdmin.id, project.key, {
      name: 'Admin room',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, DEFAULT_AUTHOR_ID);
    await acceptChannelInvite(DEFAULT_AUTHOR_ID, privateChannel.id, invite.id);

    const removedSocket = await stand.connect(two(), 'removed@2', { as: wsAdmin.id });
    const removedEvents = recordEvents(
      removedSocket,
      PROJECT_REMOVED_EVENT,
      ProjectRemovedEvent.parse,
    );

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsAdmin.id);
    expect(removed.status).toBe(204);

    const event = (await removedEvents.waitForCount(1))[0]!;
    expect(event).toEqual({
      workspaceSlug: 'team',
      projectKey: project.key,
      removedAt: expect.any(String) as string,
    });
  });

  it('orders the end of a membership before the start of the next one (UL-772)', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const socket = await stand.connect(two(), 'target@2', { as: wsMember.id });
    const addedEvents = recordEvents(socket, PROJECT_ADDED_EVENT, ProjectAddedEvent.parse);
    const removedEvents = recordEvents(socket, PROJECT_REMOVED_EVENT, ProjectRemovedEvent.parse);

    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(removed.status).toBe(204);
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);

    const [first, second] = await addedEvents.waitForCount(2);
    const [end] = await removedEvents.waitForCount(1);
    const ended = Date.parse(end!.removedAt!);
    expect(Date.parse(first!.addedAt!)).toBeLessThan(ended);
    expect(ended).toBeLessThan(Date.parse(second!.addedAt!));
  });

  it('handles concurrent removes as one 204, one 404, with a single event series and no duplicate TaskEvent', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
    await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
      method: 'PATCH',
      body: { version: 1, assigneeId: wsMember.id },
    });

    const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
    const removedEvents = recordEvents(
      targetSocket,
      CHANNEL_REMOVED_EVENT,
      ChannelRemovedEvent.parse,
    );
    const projectRemovedEvents = recordEvents(
      targetSocket,
      PROJECT_REMOVED_EVENT,
      ProjectRemovedEvent.parse,
    );

    const [a, b] = await Promise.all([
      removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id),
      removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([204, 404]);

    const members = await stand.prisma.projectMember.count({
      where: { projectId: project.id, userId: wsMember.id },
    });
    expect(members).toBe(0);

    await removedEvents.waitForCount(1);
    expect(removedEvents.events).toHaveLength(1);
    expect(removedEvents.events[0]!.channelIds).toContain(publicChannel.id);

    await projectRemovedEvents.waitForCount(1);

    // Both requests are over, so a second event would already be on its way to the same room, ahead
    // of this control message. waitForCount also rejects if a later payload failed its schema.
    const control = recordEvents(targetSocket, MESSAGE_NEW_EVENT);
    publishControlMessage(one(), wsMember.id);
    await control.waitForCount(1);
    await removedEvents.waitForCount(1);
    await projectRemovedEvents.waitForCount(1);
    expect(removedEvents.events).toHaveLength(1);
    expect(projectRemovedEvents.events).toHaveLength(1);

    const taskEvents = await stand.prisma.taskEvent.findMany({
      where: { taskId: task.id },
      orderBy: { id: 'asc' },
    });
    expect(
      taskEvents.filter((event) => event.kind === 'ASSIGNEE' && event.after === null),
    ).toHaveLength(1);
  });

  it('records the removing actor as the ASSIGNEE event actor and rejects a later PATCH reassignment', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
    await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
      method: 'PATCH',
      body: { version: 1, assigneeId: wsMember.id },
    });

    const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(removed.status).toBe(204);

    const events = await stand.prisma.taskEvent.findMany({
      where: { taskId: task.id, kind: 'ASSIGNEE' },
      orderBy: { id: 'asc' },
    });
    expect(events).toHaveLength(2);
    expect(events[0]!).toMatchObject({ actorId: DEFAULT_AUTHOR_ID, after: { id: wsMember.id } });
    expect(events[1]!).toMatchObject({ actorId: DEFAULT_AUTHOR_ID.toLowerCase(), after: null });

    const reassign = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/tasks/${task.key}`,
      {
        method: 'PATCH',
        body: { version: 3, assigneeId: wsMember.id },
      },
    );
    expect(reassign.status).toBe(400);
    expect(await errorCode(reassign)).toBe('task.assignee_not_member');
  });

  it(
    'does not block the removing admin from assigning tasks while they remove another member',
    async () => {
      const { wsAdmin, wsMember } = await setup();
      const project = await createProject(wsAdmin.id, 'WEB', 'Website');
      await addProjectMember(wsAdmin.id, project.key, wsMember.id);
      await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
      const task = await createTask(wsAdmin.id, project.key, 'Assign during removal');

      let assignPromise: Promise<Response> | null = null;
      let assignedStatus: number | null = null;
      let removePromise: Promise<Response> | null = null;

      const lockAndRun = stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM project_members
          WHERE project_id = ${project.id}::uuid AND user_id = ${wsMember.id}::uuid
          FOR UPDATE
        `;

          removePromise = removeProjectMember(wsAdmin.id, project.key, wsMember.id);

          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
            expect(blocked?.waiting).toBe(true);
          });

          // The removal now holds its lock on the admin's own row and waits for the target's. The
          // assignment must finish meanwhile, before the lock below is released.
          assignPromise = api(
            wsAdmin.id,
            `/workspaces/team/projects/${project.key}/tasks/${task.key}`,
            {
              method: 'PATCH',
              body: { version: 1, assigneeId: DEFAULT_AUTHOR_ID },
            },
          );
          void assignPromise.then((response) => {
            assignedStatus = response.status;
          });
          await waitFor(() => {
            expect(assignedStatus).toBe(200);
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      await lockAndRun;
      const [assigned, removed] = await Promise.all([assignPromise!, removePromise!]);
      expect(assigned.status).toBe(200);
      expect(removed.status).toBe(204);

      const card = TaskResponseSchema.parse(await assigned.json());
      expect(card.assignee?.id).toBe(DEFAULT_AUTHOR_ID.toLowerCase());
    },
    caseTimeout(2),
  );

  it(
    'delivers task:updated to a remaining reader and not to the removed member',
    async () => {
      const { wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
      await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
        method: 'PATCH',
        body: { version: 1, assigneeId: wsMember.id },
      });

      const readerSocket = await stand.connect(two(), 'reader@2', { as: DEFAULT_AUTHOR_ID });
      const readerUpdates = recordEvents(readerSocket, TASK_UPDATED_EVENT, TaskUpdatedEvent.parse);
      const removedSocket = await stand.connect(two(), 'removed@2', { as: wsMember.id });
      const removedUpdates = recordEvents(removedSocket, TASK_UPDATED_EVENT);

      const removed = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      expect(removed.status).toBe(204);

      const [event] = await readerUpdates.waitForCount(1);
      expect(event).toEqual({
        workspaceSlug: 'team',
        task: {
          key: task.key,
          projectKey: project.key,
          title: 'Assigned',
          status: 'TODO',
        },
        version: 3,
      });
      await expect(removedUpdates.waitForCount(1, WAIT.timeout)).rejects.toThrow();
      expect(removedUpdates.events).toHaveLength(0);
    },
    caseTimeout(2),
  );

  it(
    'names a PUBLIC channel created while the removal waits in channel:removed',
    async () => {
      const { member, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, member.id);
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
      const removedEvents = recordEvents(
        targetSocket,
        CHANNEL_REMOVED_EVENT,
        ChannelRemovedEvent.parse,
      );

      let removal: Promise<Response> | null = null;
      let publicId = '';
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM project_members
            WHERE project_id = ${project.id}::uuid AND user_id = ${wsMember.id}::uuid
            FOR UPDATE
          `;
          removal = removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            expect(blocked?.waiting).toBe(true);
          });
          // The removal has read the target's channels already; these two are newer than that.
          // Another member creates them: the removal holds a lock on the removing admin's own row.
          const open = await createChannel(member.id, project.key, {
            name: 'Late open',
            type: 'PUBLIC',
          });
          await createChannel(member.id, project.key, {
            name: 'Late secret',
            type: 'PRIVATE',
          });
          publicId = open.id;
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect((await removal!).status).toBe(204);
      const [event] = await removedEvents.waitForCount(1);
      // The PRIVATE channel was never readable for the target, so its id must not reach them.
      expect(event).toEqual({ channelIds: [publicId] });
    },
    caseTimeout(2),
  );

  it(
    'hands over a PRIVATE channel created while the removal waits on project_members',
    async () => {
      const { wsAdmin } = await setup();
      const project = await createProject(wsAdmin.id, 'WEB', 'Website');
      await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);

      let createPromise: Promise<{ id: string; type: ChannelType }> | null = null;
      let removePromise: Promise<Response> | null = null;

      const lockAndRun = stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM project_members
            WHERE project_id = ${project.id}::uuid AND user_id = ${DEFAULT_AUTHOR_ID.toLowerCase()}::uuid
            FOR UPDATE
          `;

          // Start the channel creation first and wait until it is actually blocked by our lock.
          createPromise = createChannel(DEFAULT_AUTHOR_ID, project.key, {
            name: 'Race',
            type: 'PRIVATE',
          });

          let createPid: number | null = null;
          await waitFor(async () => {
            const rows = await stand.prisma.$queryRaw<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FOR SHARE OF u%'
            `;
            expect(rows.length).toBeGreaterThanOrEqual(1);
            createPid = rows[0]!.pid;
          });

          // Only then start removal. Because channel creation locks project_members first,
          // the removal queues behind it; wait until PostgreSQL reports that queue.
          removePromise = removeProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);

          await vi.waitFor(
            async () => {
              const rows = await stand.prisma.$queryRaw<{ pid: number }[]>`
                SELECT pid FROM pg_stat_activity
                WHERE ${createPid}::int = ANY(pg_blocking_pids(pid))
                  AND query LIKE '%SELECT pm.user_id, pm.role%FROM project_members%'
              `;
              expect(rows.length).toBeGreaterThanOrEqual(1);
            },
            { timeout: 3_000, interval: 50 },
          );
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      await lockAndRun;
      const newChannel = await createPromise!;
      const removed = await removePromise!;
      expect(removed.status).toBe(204);

      const channel = await stand.prisma.channel.findUniqueOrThrow({
        where: { id: newChannel.id },
      });
      // No other project member is in the new channel, so hand-over archives it.
      expect(channel.archivedAt).not.toBeNull();
    },
    caseTimeout(1),
  );

  it('hands over an archived PRIVATE channel to a remaining member when the last admin is removed', async () => {
    const { wsAdmin, wsMember } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, wsMember.id);
    const privateChannel = await createChannel(wsAdmin.id, project.key, {
      name: 'Archived admin room',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, wsMember.id);
    await acceptChannelInvite(wsMember.id, privateChannel.id, invite.id);
    await archiveChannel(wsAdmin.id, privateChannel.id);

    const removed = await removeProjectMember(wsAdmin.id, project.key, wsAdmin.id);
    expect(removed.status).toBe(204);

    const membership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: privateChannel.id, userId: wsMember.id } },
    });
    expect(membership?.role).toBe('ADMIN');
  });

  it.each([
    ['demoted', 'a member', 403, 'project.member_remove_forbidden'],
    ['demoted', 'not a member', 403, 'project.member_remove_forbidden'],
    ['removed from the project', 'a member', 404, 'project.not_found'],
    ['removed from the project', 'not a member', 404, 'project.not_found'],
  ] as const)(
    'refuses when the removing project admin is %s while the request waits for their row and the target is %s',
    async (change, target, status, code) => {
      const { member, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, member.id);
      if (target === 'a member') {
        await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      }
      const actorRow = { projectId_userId: { projectId: project.id, userId: member.id } };
      await stand.prisma.projectMember.update({
        where: actorRow,
        data: { role: ProjectRole.ADMIN },
      });

      let removal: Promise<Response> | null = null;
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM project_members
            WHERE project_id = ${project.id}::uuid AND user_id = ${member.id}::uuid
            FOR UPDATE
          `;
          // The first access check still sees an admin; the one under the lock must not.
          removal = removeProjectMember(member.id, project.key, wsMember.id);
          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            expect(blocked?.waiting).toBe(true);
          });
          if (change === 'demoted') {
            await tx.projectMember.update({
              where: actorRow,
              data: { role: ProjectRole.MEMBER },
            });
          } else {
            await tx.projectMember.delete({ where: actorRow });
          }
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      const response = await removal!;
      expect(response.status).toBe(status);
      expect(await errorCode(response)).toBe(code);
      expect(
        await stand.prisma.projectMember.count({
          where: { projectId: project.id, userId: wsMember.id },
        }),
      ).toBe(target === 'a member' ? 1 : 0);
    },
    caseTimeout(1),
  );

  it('returns 404 when the target is not a project member', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const response = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('project.member_not_found');
  });

  it('returns 403 when a regular project member tries to remove another member', async () => {
    const { member } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, member.id);

    await noEvent(DEFAULT_AUTHOR_ID, PROJECT_REMOVED_EVENT, async () => {
      const response = await removeProjectMember(member.id, project.key, DEFAULT_AUTHOR_ID);
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('project.member_remove_forbidden');
    });
  });

  it('hides the project from a workspace outsider and a missing project alike with 404', async () => {
    const { outsider, wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const missingProject = await api(
      outsider.id,
      `/workspaces/team/projects/MISS/members/${wsMember.id}`,
      { method: 'DELETE' },
    );
    expect(missingProject.status).toBe(404);
    expect(await errorCode(missingProject)).toBe('project.not_found');

    const realProject = await removeProjectMember(outsider.id, project.key, wsMember.id);
    expect(realProject.status).toBe(404);
    expect(await errorCode(realProject)).toBe('project.not_found');
  });

  it('returns 401 without a token', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const response = await api(
      null,
      `/workspaces/team/projects/${project.key}/members/${DEFAULT_AUTHOR_ID}`,
      { method: 'DELETE' },
    );
    expect(response.status).toBe(401);
  });

  it('returns 404 on a repeated removal and keeps the project member count at zero', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);

    const first = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(first.status).toBe(204);

    const second = await removeProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    expect(second.status).toBe(404);
    expect(await errorCode(second)).toBe('project.member_not_found');

    const members = await stand.prisma.projectMember.count({
      where: { projectId: project.id, userId: wsMember.id },
    });
    expect(members).toBe(0);
  });

  it('returns 400 when userId path parameter is not a valid uuid', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const response = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members/not-a-uuid`,
      { method: 'DELETE' },
    );
    expect(response.status).toBe(400);
  });
});

describe('POST /workspaces/:slug/projects/:key/leave (UL-571)', () => {
  it('lets a project member leave and clears their PUBLIC channel membership and assignment', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const publicChannel = await createChannel(wsMember.id, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const beforeMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: publicChannel.id, userId: wsMember.id } },
    });
    expect(beforeMembership).not.toBeNull();

    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
    await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
      method: 'PATCH',
      body: { version: 1, assigneeId: wsMember.id },
    });

    const left = await leaveProject(wsMember.id, project.key);
    expect(left.status).toBe(204);

    const membership = await stand.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: wsMember.id } },
    });
    expect(membership).toBeNull();

    const channelMembership = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: publicChannel.id, userId: wsMember.id } },
    });
    expect(channelMembership).toBeNull();

    const card = TaskResponseSchema.parse(
      await (
        await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`)
      ).json(),
    );
    expect(card.assignee).toBeNull();
    expect(card.version).toBe(3);
  });

  it('hands over a PRIVATE channel when the leaving member was its last admin', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(wsAdmin.id, project.key, {
      name: 'Admin room',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, DEFAULT_AUTHOR_ID);
    await acceptChannelInvite(DEFAULT_AUTHOR_ID, privateChannel.id, invite.id);

    const left = await leaveProject(wsAdmin.id, project.key);
    expect(left.status).toBe(204);

    const admin = await stand.prisma.channelMember.findFirst({
      where: { channelId: privateChannel.id, role: 'ADMIN' },
    });
    expect(admin?.userId).toBe(DEFAULT_AUTHOR_ID.toLowerCase());
  });

  it('returns the exact channel:removed payload without exposing an unread PRIVATE channel', async () => {
    const { wsAdmin, wsMember, member } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    await addProjectMember(wsAdmin.id, project.key, wsMember.id);
    await addProjectMember(wsAdmin.id, project.key, DEFAULT_AUTHOR_ID);
    await addProjectMember(wsAdmin.id, project.key, member.id);

    const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const readablePrivate = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Readable',
      type: 'PRIVATE',
    });
    const invite = await inviteToChannel(DEFAULT_AUTHOR_ID, readablePrivate.id, wsMember.id);
    await acceptChannelInvite(wsMember.id, readablePrivate.id, invite.id);
    const unreadPrivate = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Unread',
      type: 'PRIVATE',
    });
    await inviteToChannel(DEFAULT_AUTHOR_ID, unreadPrivate.id, member.id);

    const targetSocket = await stand.connect(two(), 'leaver@2', { as: wsMember.id });
    const removedEvents = recordEvents(
      targetSocket,
      CHANNEL_REMOVED_EVENT,
      ChannelRemovedEvent.parse,
    );

    const left = await leaveProject(wsMember.id, project.key);
    expect(left.status).toBe(204);

    const events = await removedEvents.waitForCount(1);
    const ids = events[0]!.channelIds.sort();
    expect(ids).toEqual([publicChannel.id, readablePrivate.id].sort());
    expect(ids).not.toContain(unreadPrivate.id);
  });

  it(
    'stops delivering message:new from both instances after leaving, proven by control events',
    async () => {
      const { wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
        name: 'Open',
        type: 'PUBLIC',
      });

      await assertNoLaterMessages(wsMember.id, publicChannel.id, async () => {
        const left = await leaveProject(wsMember.id, project.key);
        expect(left.status).toBe(204);
      });
    },
    caseTimeout(4),
  );

  it(
    'stops delivering message:new from a PRIVATE channel after leaving, proven by control events',
    async () => {
      const { wsAdmin, wsMember } = await setup();
      const project = await createProject(wsAdmin.id, 'WEB', 'Website');
      await addProjectMember(wsAdmin.id, project.key, wsMember.id);
      const privateChannel = await createChannel(wsAdmin.id, project.key, {
        name: 'Secret',
        type: 'PRIVATE',
      });
      const invite = await inviteToChannel(wsAdmin.id, privateChannel.id, wsMember.id);
      await acceptChannelInvite(wsMember.id, privateChannel.id, invite.id);

      await assertNoLaterMessages(
        wsMember.id,
        privateChannel.id,
        async () => {
          const left = await leaveProject(wsMember.id, project.key);
          expect(left.status).toBe(204);
        },
        wsAdmin.id,
      );
    },
    caseTimeout(4),
  );

  it('delivers the exact project:removed payload to the leaving member on another instance', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);

    const leftSocket = await stand.connect(two(), 'leaver@2', { as: wsMember.id });
    const removedEvents = recordEvents(
      leftSocket,
      PROJECT_REMOVED_EVENT,
      ProjectRemovedEvent.parse,
    );

    const left = await leaveProject(wsMember.id, project.key);
    expect(left.status).toBe(204);

    const event = (await removedEvents.waitForCount(1))[0]!;
    expect(event).toEqual({
      workspaceSlug: 'team',
      projectKey: project.key,
      removedAt: expect.any(String) as string,
    });
  });

  it('lets the last project admin leave and leaves workspace-level management intact', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');

    const left = await leaveProject(wsAdmin.id, project.key);
    expect(left.status).toBe(204);

    const membership = await stand.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: wsAdmin.id } },
    });
    expect(membership).toBeNull();

    const card = await getProjectDetails(wsAdmin.id, project.key);
    expect(card.memberRole).toBeNull();
    expect(card.canManageMembers).toBe(true);
    expect(card.canLeaveProject).toBe(false);
    expect(card.canReadTasks).toBe(false);

    const reAdd = await api(wsAdmin.id, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: DEFAULT_AUTHOR_ID },
    });
    expect(reAdd.status).toBe(201);
  });

  it('handles concurrent leaves as one 204, one 404, with a single event series and no duplicate TaskEvent', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const publicChannel = await createChannel(DEFAULT_AUTHOR_ID, project.key, {
      name: 'Open',
      type: 'PUBLIC',
    });
    const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
    await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
      method: 'PATCH',
      body: { version: 1, assigneeId: wsMember.id },
    });

    const targetSocket = await stand.connect(two(), 'leaver@2', { as: wsMember.id });
    const removedEvents = recordEvents(
      targetSocket,
      CHANNEL_REMOVED_EVENT,
      ChannelRemovedEvent.parse,
    );
    const projectRemovedEvents = recordEvents(
      targetSocket,
      PROJECT_REMOVED_EVENT,
      ProjectRemovedEvent.parse,
    );

    const [a, b] = await Promise.all([
      leaveProject(wsMember.id, project.key),
      leaveProject(wsMember.id, project.key),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([204, 404]);

    const members = await stand.prisma.projectMember.count({
      where: { projectId: project.id, userId: wsMember.id },
    });
    expect(members).toBe(0);

    await removedEvents.waitForCount(1);
    expect(removedEvents.events).toHaveLength(1);
    expect(removedEvents.events[0]!.channelIds).toContain(publicChannel.id);

    await projectRemovedEvents.waitForCount(1);

    // Both requests are over, so a second event would already be on its way to the same room, ahead
    // of this control message. waitForCount also rejects if a later payload failed its schema.
    const control = recordEvents(targetSocket, MESSAGE_NEW_EVENT);
    publishControlMessage(one(), wsMember.id);
    await control.waitForCount(1);
    await removedEvents.waitForCount(1);
    await projectRemovedEvents.waitForCount(1);
    expect(removedEvents.events).toHaveLength(1);
    expect(projectRemovedEvents.events).toHaveLength(1);

    const taskEvents = await stand.prisma.taskEvent.findMany({
      where: { taskId: task.id },
      orderBy: { id: 'asc' },
    });
    expect(
      taskEvents.filter((event) => event.kind === 'ASSIGNEE' && event.after === null),
    ).toHaveLength(1);
  });

  it(
    'lets two members with cross PRIVATE hand-overs leave at the same time, recovering from a real 40P01',
    async () => {
      const { wsMember: a, member: b } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, a.id);
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, b.id);

      // A administrates C1 and is a plain member of C2; B administrates C2 and is a plain member
      // of C1. DEFAULT_AUTHOR_ID (the smallest uuid) joined both channels last, so both hand-over
      // queries lock it first (ORDER BY cm.user_id FOR SHARE OF u, wm, pm).
      const c1 = await createChannel(a.id, project.key, { name: 'Room C1', type: 'PRIVATE' });
      const inviteB = await inviteToChannel(a.id, c1.id, b.id);
      await acceptChannelInvite(b.id, c1.id, inviteB.id);
      const inviteOwnerC1 = await inviteToChannel(a.id, c1.id, DEFAULT_AUTHOR_ID);
      await acceptChannelInvite(DEFAULT_AUTHOR_ID, c1.id, inviteOwnerC1.id);

      const c2 = await createChannel(b.id, project.key, { name: 'Room C2', type: 'PRIVATE' });
      const inviteA = await inviteToChannel(b.id, c2.id, a.id);
      await acceptChannelInvite(a.id, c2.id, inviteA.id);
      const inviteOwnerC2 = await inviteToChannel(b.id, c2.id, DEFAULT_AUTHOR_ID);
      await acceptChannelInvite(DEFAULT_AUTHOR_ID, c2.id, inviteOwnerC2.id);

      let leaveA: Promise<Response> | null = null;
      let leaveB: Promise<Response> | null = null;

      const [statsBefore] = await stand.prisma.$queryRaw<{ deadlocks: bigint }[]>`
        SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()
      `;

      // Hold DEFAULT_AUTHOR_ID's project_members FOR UPDATE: A and B each delete their own
      // membership and park inside handOverPrivateChannel waiting for FOR SHARE on it. Releasing
      // the barrier lets both continue while still holding FOR UPDATE on their own membership,
      // so A waits for B and B waits for A — a deterministic PostgreSQL 40P01 deadlock. The
      // victim must retry the whole leave (access checks and hand-over) and both get 204.
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM project_members
            WHERE project_id = ${project.id}::uuid AND user_id = ${DEFAULT_AUTHOR_ID}::uuid
            FOR UPDATE
          `;

          leaveA = leaveProject(a.id, project.key);
          leaveB = leaveProject(b.id, project.key);

          await waitFor(async () => {
            const rows = await stand.prisma.$queryRaw<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
                AND query LIKE '%FOR SHARE OF u, wm, pm%'
            `;
            expect(rows.length).toBe(2);
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      const [resA, resB] = await Promise.all([leaveA!, leaveB!]);
      expect([resA.status, resB.status]).toEqual([204, 204]);

      // Observable proof that PostgreSQL really detected a deadlock (40P01) and the victim retried.
      // A backend may hold its counters back for up to 10 s while idle, so wait longer than WAIT.
      await vi.waitFor(
        async () => {
          const [statsAfter] = await stand.prisma.$queryRaw<{ deadlocks: bigint }[]>`
            SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()
          `;
          expect(statsAfter!.deadlocks - statsBefore!.deadlocks).toBeGreaterThanOrEqual(1n);
        },
        { timeout: 15_000, interval: 50 },
      );

      // Both memberships and every channel membership of A and B are gone.
      expect(
        await stand.prisma.projectMember.count({
          where: { projectId: project.id, userId: { in: [a.id, b.id] } },
        }),
      ).toBe(0);
      expect(
        await stand.prisma.channelMember.count({
          where: { channelId: { in: [c1.id, c2.id] }, userId: { in: [a.id, b.id] } },
        }),
      ).toBe(0);

      // Both PRIVATE channels survived with DEFAULT_AUTHOR_ID as their only member and ADMIN.
      for (const channelId of [c1.id, c2.id]) {
        const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
        expect(channel.archivedAt).toBeNull();
        const members = await stand.prisma.channelMember.findMany({
          where: { channelId },
          select: { userId: true, role: true },
        });
        expect(members).toEqual([{ userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' }]);
      }
    },
    caseTimeout(3),
  );

  it(
    'delivers task:updated to a remaining reader and not to the leaving member',
    async () => {
      const { wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const task = await createTask(DEFAULT_AUTHOR_ID, project.key, 'Assigned');
      await api(DEFAULT_AUTHOR_ID, `/workspaces/team/projects/${project.key}/tasks/${task.key}`, {
        method: 'PATCH',
        body: { version: 1, assigneeId: wsMember.id },
      });

      const readerSocket = await stand.connect(two(), 'reader@2', { as: DEFAULT_AUTHOR_ID });
      const readerUpdates = recordEvents(readerSocket, TASK_UPDATED_EVENT, TaskUpdatedEvent.parse);
      const leftSocket = await stand.connect(two(), 'leaver@2', { as: wsMember.id });
      const leftUpdates = recordEvents(leftSocket, TASK_UPDATED_EVENT);

      const left = await leaveProject(wsMember.id, project.key);
      expect(left.status).toBe(204);

      const [event] = await readerUpdates.waitForCount(1);
      expect(event).toEqual({
        workspaceSlug: 'team',
        task: {
          key: task.key,
          projectKey: project.key,
          title: 'Assigned',
          status: 'TODO',
        },
        version: 3,
      });
      await expect(leftUpdates.waitForCount(1, WAIT.timeout)).rejects.toThrow();
      expect(leftUpdates.events).toHaveLength(0);
    },
    caseTimeout(2),
  );

  it('returns 404 when the actor is not a project member', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const response = await leaveProject(wsMember.id, project.key);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('project.not_found');
  });

  it('returns 403 project.leave_forbidden when a workspace admin outside the project tries to leave', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');

    const response = await leaveProject(wsAdmin.id, project.key);
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('project.leave_forbidden');
  });

  it('returns 401 without a token', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const response = await api(null, `/workspaces/team/projects/${project.key}/leave`, {
      method: 'POST',
    });
    expect(response.status).toBe(401);
  });
});

describe('PATCH /workspaces/:slug/projects/:key/members/:userId/role (UL-572)', () => {
  it('promotes and demotes a member, updating role, capabilities and member list', async () => {
    const { wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);

    const before = await getProjectDetails(wsMember.id, project.key);
    expect(before.memberRole).toBe('MEMBER');
    expect(before.canManageMembers).toBe(false);

    const promoted = await changeProjectMemberRole(
      DEFAULT_AUTHOR_ID,
      project.key,
      wsMember.id,
      'ADMIN',
    );
    expect(promoted.status).toBe(200);
    expect(ProjectMemberSchema.parse(await promoted.json()).role).toBe('ADMIN');

    const afterPromote = await getProjectDetails(wsMember.id, project.key);
    expect(afterPromote.memberRole).toBe('ADMIN');
    expect(afterPromote.canManageMembers).toBe(true);
    const membersAfterPromote = await getProjectMembers(wsMember.id, project.key);
    expect(membersAfterPromote.find((m) => m.userId === wsMember.id.toLowerCase())?.role).toBe(
      'ADMIN',
    );

    const demoted = await changeProjectMemberRole(
      DEFAULT_AUTHOR_ID,
      project.key,
      wsMember.id,
      'MEMBER',
    );
    expect(demoted.status).toBe(200);

    const afterDemote = await getProjectDetails(wsMember.id, project.key);
    expect(afterDemote.memberRole).toBe('MEMBER');
    expect(afterDemote.canManageMembers).toBe(false);
    const membersAfterDemote = await getProjectMembers(wsMember.id, project.key);
    expect(membersAfterDemote.find((m) => m.userId === wsMember.id.toLowerCase())?.role).toBe(
      'MEMBER',
    );

    const add = await api(wsMember.id, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: DEFAULT_AUTHOR_ID },
    });
    expect(add.status).toBe(403);
    expect(await errorCode(add)).toBe('project.member_add_forbidden');
  });

  it.each([
    ['workspace OWNER', 'DEFAULT_AUTHOR_ID'],
    ['workspace ADMIN', 'wsAdmin'],
  ] as const)('lets a %s without a project membership change the role', async (_, actorKey) => {
    const { member, wsAdmin } = await setup();
    const creatorId = actorKey === 'wsAdmin' ? DEFAULT_AUTHOR_ID : wsAdmin.id;
    const project = await createProject(creatorId, 'WEB', 'Website');
    await addProjectMember(creatorId, project.key, member.id);
    const actorId = actorKey === 'wsAdmin' ? wsAdmin.id : DEFAULT_AUTHOR_ID;
    const response = await changeProjectMemberRole(actorId, project.key, member.id, 'ADMIN');
    expect(response.status).toBe(200);
    expect(ProjectMemberSchema.parse(await response.json()).role).toBe('ADMIN');
  });

  it.each([
    ['a workspace outsider', 'outsider'],
    ['a workspace member outside the project', 'wsMember'],
  ] as const)(
    'hides the project from %s and a missing project alike with 404',
    async (_, actorKey) => {
      const { outsider, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      const actorId = actorKey === 'outsider' ? outsider.id : wsMember.id;
      const missingProject = await changeProjectMemberRole(actorId, 'MISS', wsMember.id, 'ADMIN');
      expect(missingProject.status).toBe(404);
      expect(await errorCode(missingProject)).toBe('project.not_found');
      const realProject = await changeProjectMemberRole(actorId, project.key, wsMember.id, 'ADMIN');
      expect(realProject.status).toBe(404);
      expect(await errorCode(realProject)).toBe('project.not_found');
    },
  );

  it('returns 401 without a token', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const response = await api(
      null,
      `/workspaces/team/projects/${project.key}/members/${DEFAULT_AUTHOR_ID}/role`,
      { method: 'PATCH', body: { role: 'ADMIN' } },
    );
    expect(response.status).toBe(401);
  });

  it.each([
    ['not a project member', 'wsMember'],
    ['not a workspace member', 'outsider'],
    ['deactivated', 'deactivated'],
    ['a non-existent user', 'missing'],
  ] as const)('returns 404 project.member_not_found for a target who is %s', async (_, key) => {
    const { wsMember, outsider, deactivated } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const missingUserId = '019a8f00-0000-7000-8000-000000000fff';
    const targets = { wsMember, outsider, deactivated, missing: { id: missingUserId } } as const;
    const target = targets[key];
    const response = await changeProjectMemberRole(
      DEFAULT_AUTHOR_ID,
      project.key,
      target.id,
      'ADMIN',
    );
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('project.member_not_found');
  });

  it('returns 400 for invalid userId, project key or role', async () => {
    await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    const invalidUserId = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members/not-a-uuid/role`,
      { method: 'PATCH', body: { role: 'ADMIN' } },
    );
    expect(invalidUserId.status).toBe(400);
    const invalidKey = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/bad-key/members/${DEFAULT_AUTHOR_ID}/role`,
      { method: 'PATCH', body: { role: 'ADMIN' } },
    );
    expect(invalidKey.status).toBe(400);
    const invalidRole = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/team/projects/${project.key}/members/${DEFAULT_AUTHOR_ID}/role`,
      { method: 'PATCH', body: { role: 'OWNER' } },
    );
    expect(invalidRole.status).toBe(400);
  });

  it('allows demoting the last project admin and leaves workspace-level management intact', async () => {
    const { wsAdmin } = await setup();
    const project = await createProject(wsAdmin.id, 'WEB', 'Website');
    const demoted = await changeProjectMemberRole(wsAdmin.id, project.key, wsAdmin.id, 'MEMBER');
    expect(demoted.status).toBe(200);
    const card = await getProjectDetails(wsAdmin.id, project.key);
    expect(card.memberRole).toBe('MEMBER');
    expect(card.canManageMembers).toBe(true);
    const add = await api(wsAdmin.id, `/workspaces/team/projects/${project.key}/members`, {
      body: { userId: DEFAULT_AUTHOR_ID },
    });
    expect(add.status).toBe(201);
  });

  it(
    'delivers exactly one project:changed to the target on another instance',
    async () => {
      const { wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
      const received = recordEvents(targetSocket, PROJECT_CHANGED_EVENT, ProjectChangedEvent.parse);
      const response = await changeProjectMemberRole(
        DEFAULT_AUTHOR_ID,
        project.key,
        wsMember.id,
        'ADMIN',
      );
      expect(response.status).toBe(200);
      const [event] = await received.waitForCount(1);
      expect(event).toEqual({ workspaceSlug: 'team', projectKey: project.key });
      await expect(received.waitForCount(2, WAIT.timeout)).rejects.toThrow();
      expect(received.events).toHaveLength(1);
      const card = await getProjectDetails(wsMember.id, project.key);
      expect(card.memberRole).toBe('ADMIN');
    },
    caseTimeout(2),
  );

  it(
    'handles concurrent cross role changes without deadlock or duplicate events',
    async () => {
      const { member: a, wsMember: b } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectAdmin(DEFAULT_AUTHOR_ID, project.key, a.id);
      await addProjectAdmin(DEFAULT_AUTHOR_ID, project.key, b.id);
      const socketA = await stand.connect(one(), 'a@1', { as: a.id });
      const socketB = await stand.connect(two(), 'b@2', { as: b.id });
      const eventsA = recordEvents(socketA, PROJECT_CHANGED_EVENT, ProjectChangedEvent.parse);
      const eventsB = recordEvents(socketB, PROJECT_CHANGED_EVENT, ProjectChangedEvent.parse);
      const [responseA, responseB] = await Promise.all([
        changeProjectMemberRole(a.id, project.key, b.id, 'MEMBER'),
        changeProjectMemberRole(b.id, project.key, a.id, 'MEMBER'),
      ]);
      expect(responseA.status).not.toBe(500);
      expect(responseB.status).not.toBe(500);
      expect([responseA.status, responseB.status].sort()).toEqual([200, 403]);
      const totalEvents = () => eventsA.events.length + eventsB.events.length;
      await waitFor(() => {
        expect(totalEvents()).toBe(1);
      });
      await expect(eventsA.waitForCount(2, WAIT.timeout)).rejects.toThrow();
      await expect(eventsB.waitForCount(2, WAIT.timeout)).rejects.toThrow();
      // A second event on the other socket arriving after the first wait would pass both waits.
      expect(totalEvents()).toBe(1);
    },
    caseTimeout(3),
  );

  it(
    "does not wait for a share lock on the actor's membership",
    async () => {
      const { member, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectAdmin(DEFAULT_AUTHOR_ID, project.key, member.id);
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);

      // A channel leave or a channel role change holds such a lock while it waits for more rows.
      // Were the actor's row locked FOR UPDATE, the request would queue here until the holder
      // times out, and with a real leave the two could deadlock.
      let status = 0;
      await stand.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT role FROM project_members
            WHERE project_id = ${project.id}::uuid AND user_id = ${member.id}::uuid
            FOR SHARE
          `;
          void changeProjectMemberRole(member.id, project.key, wsMember.id, 'ADMIN').then(
            (response) => (status = response.status),
            () => undefined,
          );
          await waitFor(() => {
            expect(status).toBe(200);
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
    },
    caseTimeout(1),
  );

  it('does not emit project:changed on refusal or unchanged role', async () => {
    const { member, wsMember } = await setup();
    const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, member.id);
    await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
    const targetSocket = await stand.connect(two(), 'target@2', { as: wsMember.id });
    const received = recordEvents(targetSocket, PROJECT_CHANGED_EVENT, ProjectChangedEvent.parse);
    const refused = await changeProjectMemberRole(member.id, project.key, wsMember.id, 'ADMIN');
    expect(refused.status).toBe(403);
    const unchanged = await changeProjectMemberRole(
      DEFAULT_AUTHOR_ID,
      project.key,
      wsMember.id,
      'MEMBER',
    );
    expect(unchanged.status).toBe(200);
    await expect(received.waitForCount(1, WAIT.timeout)).rejects.toThrow();
    expect(received.events).toHaveLength(0);
  });

  it(
    'refuses when the actor loses the right while the request waits for the row lock',
    async () => {
      const { member, wsMember } = await setup();
      const project = await createProject(DEFAULT_AUTHOR_ID, 'WEB', 'Website');
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, member.id);
      await addProjectMember(DEFAULT_AUTHOR_ID, project.key, wsMember.id);
      await stand.prisma.projectMember.update({
        where: { projectId_userId: { projectId: project.id, userId: member.id } },
        data: { role: ProjectRole.ADMIN },
      });
      let patchPromise: Promise<Response> | null = null;
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM project_members
          WHERE project_id = ${project.id}::uuid AND user_id = ${member.id}::uuid
          FOR UPDATE
        `;
          patchPromise = changeProjectMemberRole(member.id, project.key, wsMember.id, 'MEMBER');
          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
            expect(blocked?.waiting).toBe(true);
          });
          await tx.projectMember.update({
            where: { projectId_userId: { projectId: project.id, userId: member.id } },
            data: { role: ProjectRole.MEMBER },
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      const response = await patchPromise!;
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('project.member_role_change_forbidden');
      const membership = await stand.prisma.projectMember.findUniqueOrThrow({
        where: { projectId_userId: { projectId: project.id, userId: wsMember.id } },
      });
      expect(membership.role).toBe('MEMBER');
    },
    caseTimeout(2),
  );
});
