// UL-285: the live task plaque. Creating a task from a message sends `task:created`, changing its
// status, title, assignee, priority or deadline (UL-817) sends `task:updated`, across two app
// instances (shared Postgres and Redis). Recipients are read after the commit (ADR-0006: no project rooms): `task:updated` reaches the live sessions
// of the project's task readers, `task:created` those who also read the message's channel.
// Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, as in message-new.int-spec.ts: the instance that
// would have emitted the unwanted event then emits a wanted one to the same socket's user room;
// one instance's broadcasts arrive in order, so once the control is there the other cannot come.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { describe, expect, it } from 'vitest';
import {
  ChannelResponseSchema,
  MessageResponse,
  TASK_CREATED_EVENT,
  TASK_UPDATED_EVENT,
  TaskCreatedEvent,
  TaskResponseSchema,
  TaskUpdatedEvent,
  WorkspaceSlug,
} from '@app/contracts';
import { AccessRepository } from '../../src/core/access/access.repository.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { PlatformRole, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { recordEvents, type EventRecorder } from './support/events.js';
import { authorization, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

/** An authenticated JSON request as the seeded author to `/api{path}` on instance 1. */
async function request(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return fetch(`${await apps[0]!.getUrl()}/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(apps[0]!),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/**
 * A fresh workspace with project WEB (base columns): the seeded author and `member` are in the
 * project, `outsider` is only in the workspace. The author has a public project channel and a DM
 * with the outsider.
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
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: outsider.id, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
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
    select: { id: true },
  });
  const created = await request(`/workspaces/${workspace.slug}/projects/WEB/channels`, {
    body: { name: `general-${unique}` },
  });
  expect(created.status).toBe(201);
  const channel = ChannelResponseSchema.parse(await created.json());
  const dm = await stand.prisma.channel.create({
    data: {
      type: 'DM',
      workspaceId: workspace.id,
      createdById: DEFAULT_AUTHOR_ID,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
          { userId: outsider.id, role: 'MEMBER' },
        ],
      },
    },
    select: { id: true },
  });
  return { workspace, project, member, outsider, channelId: channel.id, dmId: dm.id };
}

async function messageIn(channelId: string, body: string) {
  const posted = await postMessage(apps[0]!, channelId, body);
  expect(posted.status).toBe(201);
  return MessageResponse.parse(await posted.json());
}

async function createTaskFrom(slug: string, messageId: string, title: string) {
  const created = await request(`/workspaces/${slug}/projects/WEB/tasks`, {
    body: { title, sourceMessageId: messageId },
  });
  expect(created.status).toBe(201);
  return TaskResponseSchema.parse(await created.json());
}

async function patchTask(slug: string, taskKey: string, body: object) {
  const patched = await request(`/workspaces/${slug}/projects/WEB/tasks/${taskKey}`, {
    method: 'PATCH',
    body,
  });
  expect(patched.status).toBe(200);
}

function columnOf(projectId: string, category: 'REVIEW' | 'DONE') {
  return stand.prisma.boardColumn.findFirstOrThrow({
    where: { projectId, category },
    select: { id: true },
  });
}

/** A client of `userId` on instance 2, recording each task event in arrival order. */
async function listenOnSecond(label: string, userId: string) {
  const client = await stand.connect(apps[1]!, label, { as: userId });
  return {
    client,
    created: recordEvents(client, TASK_CREATED_EVENT, TaskCreatedEvent.parse),
    updated: recordEvents(client, TASK_UPDATED_EVENT, TaskUpdatedEvent.parse),
  };
}

/**
 * Proves `updated` got nothing beyond `expected`: a control `task:updated` from instance 1 (the
 * one that emits the real events) to the user's own room arrives after anything sent before it,
 * `task:created` included.
 */
async function expectOnly(
  app: INestApplication,
  client: Socket,
  userId: string,
  updated: EventRecorder<TaskUpdatedEvent>,
  expected: TaskUpdatedEvent[],
): Promise<void> {
  const control: TaskUpdatedEvent = {
    workspaceSlug: WorkspaceSlug.parse('control'),
    task: { key: 'CTL-1', projectKey: 'CTL', title: `control ${client.id ?? ''}`, status: 'TODO' },
    version: 1,
  };
  app.get(RealtimePublisher).publish(userRoom(userId), TASK_UPDATED_EVENT, control);
  await updated.waitForCount(expected.length + 1);
  expect(updated.events).toEqual([...expected, control]);
}

describe('live task plaque (UL-285)', () => {
  it('shows the plaque to a channel reader on the other instance right after the task is created', async () => {
    const { workspace, member, channelId } = await team();
    const message = await messageIn(channelId, 'login is broken');
    const reader = await listenOnSecond('member', member.id);

    const task = await createTaskFrom(workspace.slug, message.id, 'Fix login');

    await reader.created.waitForCount(1);
    expect(reader.created.events).toEqual([
      {
        workspaceSlug: workspace.slug,
        channelId,
        messageId: message.id,
        task: { key: task.key, projectKey: 'WEB', title: 'Fix login', status: 'TODO' },
        version: task.version,
      },
    ]);
  });

  it('sends the new status and version to the project readers on the other instance', async () => {
    const { workspace, project, member, channelId } = await team();
    const message = await messageIn(channelId, 'deploy failed');
    const task = await createTaskFrom(workspace.slug, message.id, 'Fix deploy');
    const reader = await listenOnSecond('member', member.id);
    const done = await columnOf(project.id, 'DONE');

    await patchTask(workspace.slug, task.key, { version: task.version, columnId: done.id });

    await reader.updated.waitForCount(1);
    expect(reader.updated.events).toEqual([
      {
        workspaceSlug: workspace.slug,
        task: { key: task.key, projectKey: 'WEB', title: 'Fix deploy', status: 'DONE' },
        version: task.version + 1,
      },
    ]);
  });

  it('sends nothing for an edit of the description alone', async () => {
    const { workspace, member, channelId } = await team();
    const message = await messageIn(channelId, 'needs details');
    const task = await createTaskFrom(workspace.slug, message.id, 'Add details');
    const reader = await listenOnSecond('member', member.id);

    // A plaque shows no description, so its edit changes nothing a plaque shows.
    await patchTask(workspace.slug, task.key, { version: task.version, description: 'Steps' });

    await expectOnly(apps[0]!, reader.client, member.id, reader.updated, []);
  });

  it('tells the project readers about a new assignee, priority and deadline (UL-817)', async () => {
    const { workspace, member, outsider, channelId } = await team();
    const message = await messageIn(channelId, 'plan this');
    const task = await createTaskFrom(workspace.slug, message.id, 'Plan it');
    const outside = await listenOnSecond('outsider', outsider.id);
    // The member is the one assigned and then unassigned: both changes must reach them, or the
    // task would not appear in, or leave, their open "My work".
    const reader = await listenOnSecond('member', member.id);
    const changes = [
      { assigneeId: member.id },
      { assigneeId: null },
      { priority: 'HIGH' },
      { dueAt: '2099-12-20T15:00:00.000Z' },
      { dueAt: null },
    ];

    for (const [index, change] of changes.entries()) {
      await patchTask(workspace.slug, task.key, { version: task.version + index, ...change });
    }

    // The payload stays what a plaque shows: it names neither the assignee nor the deadline.
    const expected = changes.map((_, index) => ({
      workspaceSlug: WorkspaceSlug.parse(workspace.slug),
      task: {
        key: task.key,
        projectKey: 'WEB',
        title: 'Plan it',
        status: 'TODO' as const,
      },
      version: task.version + index + 1,
    }));
    await expectOnly(apps[0]!, reader.client, member.id, reader.updated, expected);
    await expectOnly(apps[0]!, outside.client, outsider.id, outside.updated, []);
  });

  it('sends nothing for an edit that changes nothing (UL-817)', async () => {
    const { workspace, member, channelId } = await team();
    const message = await messageIn(channelId, 'as it is');
    const task = await createTaskFrom(workspace.slug, message.id, 'As it is');
    const reader = await listenOnSecond('member', member.id);

    await patchTask(workspace.slug, task.key, {
      version: task.version,
      assigneeId: null,
      priority: task.priority,
      dueAt: null,
    });

    await expectOnly(apps[0]!, reader.client, member.id, reader.updated, []);
  });

  it('sends nothing for a description edit that repeats the other fields (UL-817)', async () => {
    const { workspace, member, channelId } = await team();
    const message = await messageIn(channelId, 'describe it');
    const task = await createTaskFrom(workspace.slug, message.id, 'Describe it');
    const reader = await listenOnSecond('member', member.id);

    // The description changes; the priority, assignee and deadline are sent at their values.
    await patchTask(workspace.slug, task.key, {
      version: task.version,
      description: 'Steps',
      assigneeId: null,
      priority: task.priority,
      dueAt: null,
    });

    await expectOnly(apps[0]!, reader.client, member.id, reader.updated, []);
  });

  it('sends nothing to a former project member', async () => {
    const { workspace, project, member, channelId } = await team();
    const message = await messageIn(channelId, 'old issue');
    const task = await createTaskFrom(workspace.slug, message.id, 'Old issue');
    const listener = await listenOnSecond('member', member.id);
    // Removed from the project after connecting: the recipients are read per event, so the live
    // socket gets nothing (ADR-0006), even though it is still connected.
    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: project.id, userId: member.id } },
    });
    const done = await columnOf(project.id, 'DONE');

    await patchTask(workspace.slug, task.key, { version: task.version, columnId: done.id });

    await expectOnly(apps[0]!, listener.client, member.id, listener.updated, []);
  });

  it('sends nothing to a workspace member outside the project, even one who reads the message', async () => {
    const { workspace, project, outsider, dmId } = await team();
    const listener = await listenOnSecond('outsider', outsider.id);
    // The outsider reads the DM but not the tasks of WEB: no plaque appears for them, as in the
    // history (UL-284), and the status change does not reach them either.
    const message = await messageIn(dmId, 'can you look at this?');
    const task = await createTaskFrom(workspace.slug, message.id, 'Look at it');
    const review = await columnOf(project.id, 'REVIEW');
    await patchTask(workspace.slug, task.key, { version: task.version, columnId: review.id });

    await expectOnly(apps[0]!, listener.client, outsider.id, listener.updated, []);
    expect(listener.created.events).toEqual([]);
  });

  it('does not send task:created to a project member who cannot read the source channel', async () => {
    const { workspace, member, dmId } = await team();
    const listener = await listenOnSecond('member', member.id);
    const message = await messageIn(dmId, 'private note');

    const task = await createTaskFrom(workspace.slug, message.id, 'From a DM');
    // The member reads the task (their project) but not the DM it came from, so they learn nothing
    // about the message. The later rename is emitted by the same instance after the creation, so
    // once it has arrived, a `task:created` sent before it would have arrived too.
    await patchTask(workspace.slug, task.key, { version: task.version, title: 'Renamed' });

    await listener.updated.waitForCount(2);
    expect(listener.updated.events.map(({ task }) => task.title)).toEqual(['From a DM', 'Renamed']);
    expect(listener.created.events).toEqual([]);
  });

  describe('an impersonation session (ADR-0007 §7.5)', () => {
    const HOUR = 60 * 60 * 1000;

    /**
     * A platform admin signed in as the seeded author, who reads the project's tasks, its public
     * channel and the DM. Returns the impersonation session and the admin's own session.
     */
    async function impersonateAuthor() {
      const admin = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name: 'support',
          email: `support-${randomUUID().slice(0, 8)}@users.invalid`,
          passwordHash: '!',
          platformRole: PlatformRole.PLATFORM_ADMIN,
        },
        select: { id: true },
      });
      const parent = await stand.prisma.session.create({
        data: {
          userId: admin.id,
          refreshTokenHash: `hash-${admin.id}`,
          expiresAt: new Date(Date.now() + HOUR),
          adminModeUntil: new Date(Date.now() + HOUR),
        },
        select: { id: true },
      });
      const session = await stand.prisma.session.create({
        data: {
          userId: DEFAULT_AUTHOR_ID,
          impersonatorId: admin.id,
          parentSessionId: parent.id,
          expiresAt: new Date(Date.now() + HOUR),
        },
        select: { id: true },
      });
      await stand.prisma.impersonation.create({
        data: {
          adminUserId: admin.id,
          targetUserId: DEFAULT_AUTHOR_ID,
          parentSessionId: parent.id,
          sessionId: session.id,
          reason: 'support ticket',
          ticketRef: 'SUP-1',
          expiresAt: new Date(Date.now() + HOUR),
        },
      });
      return { sessionId: session.id, parentId: parent.id };
    }

    const recipients = async (projectId: string, channelId?: string) =>
      (
        await apps[0]!.get(AccessRepository).listProjectTaskReaderSessionIds(projectId, channelId)
      ).map(({ id }) => id);

    it('gets task:created only for a PUBLIC source channel and never task:updated', async () => {
      const { project, channelId, dmId } = await team();
      const { sessionId } = await impersonateAuthor();

      expect(await recipients(project.id, channelId)).toContain(sessionId);
      // A DM's message and title stay hidden from the admin, and an event with no channel to
      // allow it by does not reach the session at all.
      expect(await recipients(project.id, dmId)).not.toContain(sessionId);
      expect(await recipients(project.id)).not.toContain(sessionId);
    });

    it('gets nothing once the admin session is revoked or leaves Admin Mode', async () => {
      const { project, channelId } = await team();
      const revoked = await impersonateAuthor();
      const modeEnded = await impersonateAuthor();
      await stand.prisma.session.update({
        where: { id: revoked.parentId },
        data: { revokedAt: new Date() },
      });
      await stand.prisma.session.update({
        where: { id: modeEnded.parentId },
        data: { adminModeUntil: null },
      });

      const sessions = await recipients(project.id, channelId);
      expect(sessions).not.toContain(revoked.sessionId);
      expect(sessions).not.toContain(modeEnded.sessionId);
    });
  });
});
