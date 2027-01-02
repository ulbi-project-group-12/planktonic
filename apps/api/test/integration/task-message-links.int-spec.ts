// Messages linked to a task (UL-287) against a real Postgres. Run with `pnpm test:integration`;
// `pnpm test` skips this directory.
//
// The key properties: a link into a channel the reader cannot read is neither shown nor counted;
// only a message the user reads can be linked, and only to a task the user may edit (403 either
// way); a deleted message stays a tombstone until someone unlinks it; linking twice is a no-op.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ListTaskLinkedMessagesResponseSchema,
  TaskLinkedMessageSchema,
  TaskResponseSchema,
} from '@app/contracts';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
}

/**
 * A workspace with project WEB where the seeded author and `colleague` are project members, plus
 * two channels: a DM both of them read and a PRIVATE project channel only the author is in.
 */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const colleague = await createUser('Colleague');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
          { userId: colleague.id, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: {
            create: [
              { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
              { userId: colleague.id, role: 'MEMBER' },
            ],
          },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const project = workspace.projects[0]!;
  const dm = await stand.prisma.channel.create({
    data: {
      type: 'DM',
      workspaceId: workspace.id,
      createdById: DEFAULT_AUTHOR_ID,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
          { userId: colleague.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const secret = await stand.prisma.channel.create({
    data: {
      type: 'PRIVATE',
      name: `secret-${unique}`,
      workspaceId: workspace.id,
      projectId: project.id,
      createdById: DEFAULT_AUTHOR_ID,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' } },
    },
  });
  return { workspace, project, colleague, dm, secret };
}

async function addMessage(channelId: string, body: string) {
  return stand.prisma.message.create({
    data: {
      channelId,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: randomUUID(),
      body,
      bodyText: body,
      seq: BigInt(Date.now()),
    },
  });
}

async function call(method: string, path: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: method === 'POST' ? JSON.stringify({ title: 'Agreed API', description: '' }) : undefined,
  });
}

async function createTask(slug: string) {
  const response = await call('POST', `/workspaces/${slug}/projects/WEB/tasks`);
  expect(response.status).toBe(201);
  return TaskResponseSchema.parse(await response.json());
}

const linksPath = (slug: string, taskKey: string, messageId?: string) =>
  `/workspaces/${slug}/projects/WEB/tasks/${taskKey}/linked-messages${messageId ? `/${messageId}` : ''}`;

async function listLinks(slug: string, taskKey: string, userId = DEFAULT_AUTHOR_ID) {
  const response = await call('GET', linksPath(slug, taskKey), userId);
  expect(response.status).toBe(200);
  return ListTaskLinkedMessagesResponseSchema.parse(await response.json());
}

describe('messages linked to a task (UL-287)', () => {
  it('hides and does not count a link into a channel the reader cannot read', async () => {
    const { workspace, colleague, dm, secret } = await fixture();
    const task = await createTask(workspace.slug);
    const open = await addMessage(dm.id, 'Agreed in the DM');
    const hidden = await addMessage(secret.id, 'Agreed in the private channel');

    const linked = await call('PUT', linksPath(workspace.slug, task.key, open.id));
    expect(linked.status).toBe(200);
    expect(TaskLinkedMessageSchema.parse(await linked.json())).toMatchObject({
      messageId: open.id,
      channelId: dm.id,
      authorName: 'test-user',
      preview: 'Agreed in the DM',
      deleted: false,
    });
    expect((await call('PUT', linksPath(workspace.slug, task.key, hidden.id))).status).toBe(200);

    const authorView = await listLinks(workspace.slug, task.key);
    expect(authorView.map((link) => link.messageId)).toEqual([open.id, hidden.id]);

    // The colleague is in the project but not in the private channel: one link, no trace of the
    // second — the array has exactly one element and nothing else in the answer counts links.
    const colleagueView = await listLinks(workspace.slug, task.key, colleague.id);
    expect(colleagueView).toEqual([authorView[0]]);

    // Somebody of no workspace learns neither the task nor its links.
    const outsider = await createUser('Outsider');
    const refused = await call('GET', linksPath(workspace.slug, task.key), outsider.id);
    expect(refused.status).toBe(404);
  });

  it('links twice without a duplicate and keeps the first link time', async () => {
    const { workspace, dm } = await fixture();
    const task = await createTask(workspace.slug);
    const message = await addMessage(dm.id, 'Once is enough');

    const first = TaskLinkedMessageSchema.parse(
      await (await call('PUT', linksPath(workspace.slug, task.key, message.id))).json(),
    );
    const second = TaskLinkedMessageSchema.parse(
      await (await call('PUT', linksPath(workspace.slug, task.key, message.id))).json(),
    );
    expect(second.linkedAt).toBe(first.linkedAt);
    expect(await listLinks(workspace.slug, task.key)).toHaveLength(1);
  });

  it('refuses to link a message the user cannot read (403)', async () => {
    const { workspace, colleague, secret } = await fixture();
    const task = await createTask(workspace.slug);
    const hidden = await addMessage(secret.id, 'Not for the colleague');

    const response = await call(
      'PUT',
      linksPath(workspace.slug, task.key, hidden.id),
      colleague.id,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'task.link_message_forbidden' });
    // An id nobody used gives the same answer, so the 403 does not confirm the message exists.
    const unknown = await call(
      'PUT',
      linksPath(workspace.slug, task.key, '019b0000-0000-7000-8000-000000000000'),
      colleague.id,
    );
    expect(unknown.status).toBe(403);
    expect(await stand.prisma.taskMessageLink.count()).toBe(0);
  });

  it('refuses to link to a task the user may not edit (403)', async () => {
    const { workspace, dm } = await fixture();
    const task = await createTask(workspace.slug);
    const message = await addMessage(dm.id, 'Owner reads the DM');
    // A workspace owner sees every project but edits tasks only as a project member.
    const owner = await createUser('Owner');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: owner.id, role: 'OWNER' },
    });
    await stand.prisma.channelMember.create({
      data: { channelId: dm.id, userId: owner.id, role: 'MEMBER' },
    });

    const response = await call('PUT', linksPath(workspace.slug, task.key, message.id), owner.id);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'task.write_forbidden' });
  });

  it('shows a deleted message as a tombstone until it is unlinked', async () => {
    const { workspace, dm } = await fixture();
    const task = await createTask(workspace.slug);
    const message = await addMessage(dm.id, 'Soon gone');
    expect((await call('PUT', linksPath(workspace.slug, task.key, message.id))).status).toBe(200);
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), deletedById: DEFAULT_AUTHOR_ID, body: '', bodyText: '' },
    });

    expect(await listLinks(workspace.slug, task.key)).toEqual([
      expect.objectContaining({
        messageId: message.id,
        authorName: null,
        preview: null,
        deleted: true,
      }),
    ]);

    expect((await call('DELETE', linksPath(workspace.slug, task.key, message.id))).status).toBe(
      204,
    );
    expect(await listLinks(workspace.slug, task.key)).toEqual([]);
    // Unlinking again is already the wanted state.
    expect((await call('DELETE', linksPath(workspace.slug, task.key, message.id))).status).toBe(
      204,
    );
  });

  it('does not let a reader of the task unlink a message they cannot see (404)', async () => {
    const { workspace, colleague, secret } = await fixture();
    const task = await createTask(workspace.slug);
    const hidden = await addMessage(secret.id, 'Private agreement');
    expect((await call('PUT', linksPath(workspace.slug, task.key, hidden.id))).status).toBe(200);

    const response = await call(
      'DELETE',
      linksPath(workspace.slug, task.key, hidden.id),
      colleague.id,
    );
    expect(response.status).toBe(404);
    expect(await listLinks(workspace.slug, task.key)).toHaveLength(1);
  });
});
