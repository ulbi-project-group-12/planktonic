// The task plaques of the history page (UL-284) against a real Postgres. Run with
// `pnpm test:integration`; `pnpm test` skips this directory.
//
// The key properties: the page carries key, title and status of the tasks created from its
// messages; a reader without `project.task.read` in the task's project gets no plaque at all;
// several tasks of one message all show; a tombstone keeps its plaque (it links to the task,
// not to the erased text).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GetMessagesResponse, TaskResponseSchema } from '@app/contracts';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false, rateLimits: NO_RATE_LIMITS });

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

/** A DM between the seeded author and the given user: a channel with no project of its own. */
async function addDmMessage(workspaceId: string, otherUserId: string, body: string) {
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'DM',
      workspaceId,
      createdById: DEFAULT_AUTHOR_ID,
      members: {
        create: [...new Set([DEFAULT_AUTHOR_ID, otherUserId])].map((userId) => ({
          userId,
          role: 'MEMBER' as const,
        })),
      },
    },
  });
  const message = await stand.prisma.message.create({
    data: {
      channelId: channel.id,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: randomUUID(),
      body,
      bodyText: body,
      seq: 1,
    },
  });
  return { channel, message };
}

async function createUser(name: string, email: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email, passwordHash: '!' },
  });
}

async function createTaskFrom(slug: string, title: string, sourceMessageId: string) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title, description: 'details', sourceMessageId }),
  });
}

async function getHistory(channelId: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/messages`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

describe('task plaques in the message history (UL-284)', () => {
  it('carries key, title and status of the task created from a message', async () => {
    const { workspace } = await fixture();
    const { channel, message } = await addDmMessage(workspace.id, DEFAULT_AUTHOR_ID, 'bug here');
    const created = await createTaskFrom(workspace.slug, 'Bug from chat', message.id);
    expect(created.status).toBe(201);
    const task = TaskResponseSchema.parse(await created.json());

    const history = await getHistory(channel.id);
    expect(history.status).toBe(200);
    const { messages } = GetMessagesResponse.parse(await history.json());
    const row = messages.find((m) => m.id === message.id);
    expect(row?.tasks).toEqual([
      { key: task.key, projectKey: 'WEB', title: 'Bug from chat', status: 'TODO' },
    ]);
  });

  it('leaves the tasks field out for a plain message', async () => {
    const { workspace } = await fixture();
    const { channel } = await addDmMessage(workspace.id, DEFAULT_AUTHOR_ID, 'just talk');

    const history = await getHistory(channel.id);
    const { messages } = GetMessagesResponse.parse(await history.json());
    expect(messages[0]).not.toHaveProperty('tasks');
  });

  it('hides the plaque from a channel member who cannot read the task project', async () => {
    const { workspace } = await fixture();
    // The other DM participant is a workspace member but not a project member: they read the
    // conversation, yet the task's key and title are as hidden from them as the project itself.
    const outsider = await createUser('DM participant', 'ul284-dm@users.invalid');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: outsider.id, role: 'MEMBER' },
    });
    const { channel, message } = await addDmMessage(workspace.id, outsider.id, 'bug here');
    expect((await createTaskFrom(workspace.slug, 'Secret project task', message.id)).status).toBe(
      201,
    );

    const authorView = await getHistory(channel.id);
    const authorMessages = GetMessagesResponse.parse(await authorView.json()).messages;
    expect(authorMessages[0]?.tasks).toHaveLength(1);

    const outsiderView = await getHistory(channel.id, outsider.id);
    expect(outsiderView.status).toBe(200);
    const outsiderMessages = GetMessagesResponse.parse(await outsiderView.json()).messages;
    expect(outsiderMessages[0]).not.toHaveProperty('tasks');
  });

  it('shows every task when one message spawned two', async () => {
    const { workspace } = await fixture();
    const { channel, message } = await addDmMessage(workspace.id, DEFAULT_AUTHOR_ID, 'two bugs');
    expect((await createTaskFrom(workspace.slug, 'First task', message.id)).status).toBe(201);
    expect((await createTaskFrom(workspace.slug, 'Second task', message.id)).status).toBe(201);

    const history = await getHistory(channel.id);
    const { messages } = GetMessagesResponse.parse(await history.json());
    expect(messages[0]?.tasks).toEqual([
      { key: 'WEB-1', projectKey: 'WEB', title: 'First task', status: 'TODO' },
      { key: 'WEB-2', projectKey: 'WEB', title: 'Second task', status: 'TODO' },
    ]);
  });

  it('keeps the plaque on a tombstone: it links to the task, not to the erased text', async () => {
    const { workspace } = await fixture();
    const { channel, message } = await addDmMessage(workspace.id, DEFAULT_AUTHOR_ID, 'gone soon');
    expect((await createTaskFrom(workspace.slug, 'Surviving task', message.id)).status).toBe(201);
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const history = await getHistory(channel.id);
    const { messages } = GetMessagesResponse.parse(await history.json());
    expect(messages[0]?.deletedAt).not.toBeNull();
    expect(messages[0]?.tasks).toEqual([
      { key: 'WEB-1', projectKey: 'WEB', title: 'Surviving task', status: 'TODO' },
    ]);
  });
});
