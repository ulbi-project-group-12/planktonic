// UL-250: personal saved messages over REST, on a real database. A save is the user's own mark:
// another user never sees it; the list hides a message from a channel the user can no longer read
// (and shows it again once access is back); a deleted message is listed without its text.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  ChannelSavedMessageIdsResponse,
  ListSavedMessagesResponse,
  MessageResponse,
} from '@app/contracts';
import { authorization, deleteMessage, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'] });
const app = (): INestApplication => stand.apps[0]!;

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return user.id;
}

/** ada and bob in project WEB; `general` is PUBLIC, `secret` is PRIVATE with both as members. */
async function arrange() {
  const [ada, bob] = (await Promise.all(['ada', 'bob'].map(createUser))) as [string, string];
  const member = (userId: string) => ({ userId, role: 'MEMBER' as const });
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'team',
      slug: 'team',
      members: { create: [member(ada), member(bob)] },
      projects: {
        create: { key: 'WEB', name: 'web', members: { create: [member(ada), member(bob)] } },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = async (type: 'PUBLIC' | 'PRIVATE', members: string[] = []) =>
    (
      await stand.prisma.channel.create({
        data: {
          type,
          name: type.toLowerCase(),
          workspaceId: workspace.id,
          projectId: workspace.projects[0]!.id,
          createdById: ada,
          members: { create: members.map(member) },
        },
        select: { id: true },
      })
    ).id;
  return {
    ada,
    bob,
    general: await channel('PUBLIC'),
    secret: await channel('PRIVATE', [ada, bob]),
  };
}

async function post(channelId: string, userId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(app(), channelId, body, undefined, userId);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function call(userId: string, method: string, path: string): Promise<Response> {
  return fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: { authorization: await authorization(app(), userId) },
  });
}

const savePath = (channelId: string, messageId: string) =>
  `/channels/${channelId}/messages/${messageId}/saved`;

async function savedList(userId: string, query = ''): Promise<ListSavedMessagesResponse> {
  const response = await call(userId, 'GET', `/workspaces/team/saved-messages${query}`);
  expect(response.status).toBe(200);
  return ListSavedMessagesResponse.parse(await response.json());
}

describe('saved messages (UL-250)', () => {
  it('saves, lists newest first, marks the channel, and removes, idempotently', async () => {
    const world = await arrange();
    const first = await post(world.general, world.bob, 'first');
    const second = await post(world.general, world.bob, 'second');

    expect((await call(world.ada, 'PUT', savePath(world.general, first.id))).status).toBe(204);
    expect((await call(world.ada, 'PUT', savePath(world.general, second.id))).status).toBe(204);
    // Saving again is not a second row.
    expect((await call(world.ada, 'PUT', savePath(world.general, first.id))).status).toBe(204);

    const list = await savedList(world.ada);
    expect(list.items.map((item) => item.message.id)).toEqual([second.id, first.id]);
    expect(list.items[0]?.channel).toMatchObject({ id: world.general, projectKey: 'WEB' });
    expect(list.nextCursor).toBeNull();

    const ids = await call(world.ada, 'GET', `/channels/${world.general}/saved-messages`);
    expect(ChannelSavedMessageIdsResponse.parse(await ids.json()).messageIds).toEqual([
      second.id,
      first.id,
    ]);

    expect((await call(world.ada, 'DELETE', savePath(world.general, first.id))).status).toBe(204);
    expect((await call(world.ada, 'DELETE', savePath(world.general, first.id))).status).toBe(204);
    expect((await savedList(world.ada)).items.map((item) => item.message.id)).toEqual([second.id]);
  });

  it('pages with the cursor', async () => {
    const world = await arrange();
    const messages = [];
    for (const body of ['a', 'b', 'c']) messages.push(await post(world.general, world.ada, body));
    for (const message of messages) {
      await call(world.ada, 'PUT', savePath(world.general, message.id));
    }
    const page = await savedList(world.ada, '?limit=2');
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const rest = await savedList(
      world.ada,
      `?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`,
    );
    expect(rest.nextCursor).toBeNull();
    const seen = [...page.items, ...rest.items].map((item) => item.message.id);
    expect(seen.toSorted()).toEqual(messages.map((message) => message.id).toSorted());
  });

  it('is personal: another user sees none of it', async () => {
    const world = await arrange();
    const message = await post(world.general, world.ada, 'mine');
    await call(world.ada, 'PUT', savePath(world.general, message.id));

    expect((await savedList(world.bob)).items).toEqual([]);
    const ids = await call(world.bob, 'GET', `/channels/${world.general}/saved-messages`);
    expect(ChannelSavedMessageIdsResponse.parse(await ids.json()).messageIds).toEqual([]);
    // bob's DELETE touches only bob's rows.
    await call(world.bob, 'DELETE', savePath(world.general, message.id));
    expect((await savedList(world.ada)).items).toHaveLength(1);
  });

  it('hides a save from a private channel the user left, and shows it again on return', async () => {
    const world = await arrange();
    const message = await post(world.secret, world.bob, 'secret plan');
    expect((await call(world.ada, 'PUT', savePath(world.secret, message.id))).status).toBe(204);
    expect((await savedList(world.ada)).items).toHaveLength(1);

    await stand.prisma.channelMember.deleteMany({
      where: { channelId: world.secret, userId: world.ada },
    });
    expect((await savedList(world.ada)).items).toEqual([]);
    expect((await call(world.ada, 'GET', `/channels/${world.secret}/saved-messages`)).status).toBe(
      404,
    );

    await stand.prisma.channelMember.create({
      data: { channelId: world.secret, userId: world.ada, role: 'MEMBER' },
    });
    expect((await savedList(world.ada)).items.map((item) => item.message.id)).toEqual([message.id]);
  });

  it('lists a deleted message without its text, and refuses to save one', async () => {
    const world = await arrange();
    const kept = await post(world.general, world.ada, 'to be deleted');
    await call(world.ada, 'PUT', savePath(world.general, kept.id));
    expect((await deleteMessage(app(), world.general, kept.id, world.ada)).status).toBe(200);

    const [item] = (await savedList(world.ada)).items;
    expect(item?.message.deletedAt).not.toBeNull();
    expect(item?.message.body).toBe('');
    expect(JSON.stringify(item)).not.toContain('to be deleted');

    const gone = await post(world.general, world.ada, 'gone');
    await deleteMessage(app(), world.general, gone.id, world.ada);
    expect((await call(world.ada, 'PUT', savePath(world.general, gone.id))).status).toBe(404);
  });

  it('answers 404 for a channel the user cannot read and for a message of another channel', async () => {
    const world = await arrange();
    const carol = await createUser('carol');
    const message = await post(world.general, world.ada, 'hi');
    expect((await call(carol, 'PUT', savePath(world.general, message.id))).status).toBe(404);
    expect((await call(world.ada, 'PUT', savePath(world.secret, message.id))).status).toBe(404);
    expect((await call(carol, 'GET', '/workspaces/team/saved-messages')).status).toBe(404);
  });
});
