import { randomUUID } from 'node:crypto';
import { TaskResponseSchema, TaskVersionConflictResponseSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const HIDDEN = {
  messageId: null,
  channelId: null,
  authorName: null,
  preview: null,
  deleted: false,
  channelReadable: false,
};

/**
 * A project of the author and Bob. The author's task WEB-1 was made from a reply in a private
 * channel, is assigned to Bob, who is not in that channel, and has the thread's root linked by hand.
 */
async function setup(type: 'PRIVATE' | 'PUBLIC' = 'PRIVATE') {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const bob = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Bob',
      email: `bob-${unique}@users.invalid`,
      passwordHash: '!',
    },
  });
  const members = {
    create: [DEFAULT_AUTHOR_ID, bob.id].map((userId) => ({ userId, role: 'MEMBER' as const })),
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members,
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members,
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
      createdById: DEFAULT_AUTHOR_ID,
      name: `chan-${unique}`,
      members: { create: [{ userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' }] },
    },
  });
  const addMessage = (
    body: string,
    more: { seq?: number; parentId?: string; threadSeq?: number },
  ) =>
    stand.prisma.message.create({
      data: {
        channelId: channel.id,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        body,
        bodyText: body,
        ...more,
      },
    });
  const root = await addMessage('the outage began at noon', { seq: 1 });
  const reply = await addMessage('login is broken', { parentId: root.id, threadSeq: 1 });

  const base = `/workspaces/${slug}`;
  const card = `${base}/projects/WEB/tasks/WEB-1`;
  const send = async (
    method: string,
    path: string,
    { userId = DEFAULT_AUTHOR_ID, header, body }: Caller & { body?: object } = {},
  ) => {
    const app = stand.apps[0]!;
    const response = await fetch(`${await app.getUrl()}/api${path}`, {
      method,
      headers: {
        authorization: header ?? (await authorization(app, userId)),
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  };
  const created = await send('POST', `${base}/projects/WEB/tasks`, {
    body: { title: 'Fix login', sourceMessageId: reply.id, assigneeId: bob.id },
  });
  expect(created.status).toBe(201);
  expect((await send('PUT', `${card}/linked-messages/${root.id}`)).status).toBeLessThan(300);

  /** Every read that gives this task, by name. */
  const reads = async (caller: Caller) => {
    const paths = {
      card,
      list: `${base}/projects/WEB/tasks`,
      board: `${base}/projects/WEB/board`,
      mine: `${base}/my-tasks`,
      mentions: `${base}/projects/WEB/tasks/mentions?keys=WEB-1`,
      history: `${card}/events`,
      linked: `${card}/linked-messages`,
    };
    const answers = await Promise.all(
      Object.entries(paths).map(async ([name, path]) => {
        const { status, text } = await send('GET', path, caller);
        expect({ name, status }).toEqual({ name, status: 200 });
        return [name, text] as const;
      }),
    );
    return Object.fromEntries(answers) as Record<keyof typeof paths, string>;
  };
  /** Nothing of the closed discussion is anywhere in the raw body. */
  const expectNothingOf = (text: string) => {
    for (const secret of [channel.id, root.id, reply.id, root.body, reply.body]) {
      expect(text).not.toContain(secret);
    }
  };
  return { bob, channel, root, reply, card, send, reads, expectNothingOf };
}

interface Caller {
  userId?: string;
  /** A ready `Authorization` header (an impersonation session). */
  header?: string;
}

const sourceOf = (text: string) => TaskResponseSchema.parse(JSON.parse(text)).sourceMessage;

describe('the source of a task for a reader without its channel (UL-884)', () => {
  it('gives a member outside the private channel no id of it in any read of the task', async () => {
    const { bob, reads, expectNothingOf } = await setup();
    const answers = await reads({ userId: bob.id });
    for (const text of Object.values(answers)) expectNothingOf(text);
    expect(sourceOf(answers.card)).toEqual(HIDDEN);
    expect(TaskResponseSchema.parse(JSON.parse(answers.card)).thread).toEqual({ readable: false });
    // Absent, and not even counted.
    expect(JSON.parse(answers.linked)).toEqual([]);
    expect(JSON.parse(answers.mine)).toHaveLength(1);
  });

  it('gives a member of the channel both ids', async () => {
    const { channel, root, reply, reads } = await setup();
    const answers = await reads({});
    expect(sourceOf(answers.card)).toEqual({
      messageId: reply.id,
      channelId: channel.id,
      authorName: 'test-user',
      preview: 'login is broken',
      deleted: false,
      channelReadable: true,
    });
    expect(TaskResponseSchema.parse(JSON.parse(answers.card)).thread).toEqual({
      readable: true,
      rootId: root.id,
      channelId: channel.id,
    });
    expect(JSON.parse(answers.linked)).toEqual([
      expect.objectContaining({ messageId: root.id, channelId: channel.id }),
    ]);
  });

  it('takes the ids away with the channel, and gives them back with it', async () => {
    const { bob, channel, reply, send, card, expectNothingOf } = await setup();
    const member = { channelId: channel.id, userId: bob.id };
    await stand.prisma.channelMember.create({ data: { ...member, role: 'MEMBER' } });
    const caller = { userId: bob.id };
    expect(sourceOf((await send('GET', card, caller)).text)).toMatchObject({ messageId: reply.id });

    await stand.prisma.channelMember.deleteMany({ where: member });
    expectNothingOf((await send('GET', card, caller)).text);

    await stand.prisma.channelMember.create({ data: { ...member, role: 'MEMBER' } });
    expect(sourceOf((await send('GET', card, caller)).text)).toMatchObject({ messageId: reply.id });
  });

  it('says nothing of a deletion in the closed channel', async () => {
    const { bob, reply, send, card } = await setup();
    await stand.prisma.message.update({
      where: { id: reply.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });
    expect(sourceOf((await send('GET', card, { userId: bob.id })).text)).toEqual(HIDDEN);
    expect(sourceOf((await send('GET', card)).text)).toMatchObject({
      messageId: reply.id,
      deleted: true,
      channelReadable: true,
    });
  });

  it('hides them in the answers to an edit and a move, and in their conflicts', async () => {
    const { bob, send, card, expectNothingOf } = await setup();
    const caller = { userId: bob.id };
    const edited = await send('PATCH', card, { ...caller, body: { version: 1, title: 'Fix it' } });
    expect(edited.status).toBe(200);
    expectNothingOf(edited.text);
    expect(sourceOf(edited.text)).toEqual(HIDDEN);

    const { column } = TaskResponseSchema.parse(JSON.parse(edited.text));
    const move = { toColumnId: column.id, beforeId: null, afterId: null };
    const moved = await send('POST', `${card}/move`, { ...caller, body: { ...move, version: 2 } });
    expect(moved.status).toBeLessThan(300);
    expectNothingOf(moved.text);
    expect(sourceOf(moved.text)).toEqual(HIDDEN);

    for (const refused of [
      await send('PATCH', card, { ...caller, body: { version: 1, title: 'Stale' } }),
      await send('POST', `${card}/move`, { ...caller, body: { ...move, version: 1 } }),
    ]) {
      expect(refused.status).toBe(409);
      expectNothingOf(refused.text);
      const { task } = TaskVersionConflictResponseSchema.parse(JSON.parse(refused.text));
      expect(task.sourceMessage).toEqual(HIDDEN);
    }
  });

  it('hides a private source from a support session of its own reader, not a public one', async () => {
    const closed = await setup();
    const header = await impersonate(stand, DEFAULT_AUTHOR_ID);
    const answers = await closed.reads({ header });
    for (const text of Object.values(answers)) closed.expectNothingOf(text);
    expect(sourceOf(answers.card)).toEqual(HIDDEN);

    const open = await setup('PUBLIC');
    expect(sourceOf((await open.send('GET', open.card, { header })).text)).toMatchObject({
      messageId: open.reply.id,
      channelReadable: true,
    });
  });
});
