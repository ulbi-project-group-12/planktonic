// UL-200: forwarding over REST on a real database. The copy is a new message of the target with
// the note as its body and an immutable snapshot of the original; later edits or the deletion of
// the original do not change it. Access is checked on both sides, and a message from a closed
// channel cannot go to a public one. Run with `pnpm test:integration`.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { GetMessagesResponse, MessageResponse } from '@app/contracts';
import { authorization, deleteMessage, patchMessage, postMessage } from './support/http.js';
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

/**
 * ada and bob are in project WEB, carol only in the workspace. `general` and `random` are PUBLIC,
 * `secret` is PRIVATE with ada and bob, `dm` is ada and bob's DM.
 */
async function arrange() {
  const [ada, bob, carol] = (await Promise.all(['ada', 'bob', 'carol'].map(createUser))) as [
    string,
    string,
    string,
  ];
  const member = (userId: string) => ({ userId, role: 'MEMBER' as const });
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'team',
      slug: 'team',
      members: { create: [member(ada), member(bob), member(carol)] },
      projects: {
        create: { key: 'WEB', name: 'web', members: { create: [member(ada), member(bob)] } },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const projectId = workspace.projects[0]!.id;
  const channel = async (type: 'PUBLIC' | 'PRIVATE' | 'DM', name: string, members: string[] = []) =>
    (
      await stand.prisma.channel.create({
        data: {
          type,
          name: type === 'DM' ? null : name,
          workspaceId: workspace.id,
          projectId: type === 'DM' ? null : projectId,
          createdById: ada,
          members: { create: members.map(member) },
        },
        select: { id: true },
      })
    ).id;
  return {
    ada,
    bob,
    carol,
    general: await channel('PUBLIC', 'general'),
    random: await channel('PUBLIC', 'random'),
    secret: await channel('PRIVATE', 'secret', [ada, bob]),
    dm: await channel('DM', 'dm', [ada, bob]),
  };
}

async function post(channelId: string, userId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(app(), channelId, body, randomUUIDv7(), userId);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function forward(
  userId: string,
  from: { channelId: string; messageId: string },
  targetChannelId: string,
  note?: string,
  clientMsgId = randomUUIDv7(),
): Promise<Response> {
  return fetch(
    `${await app().getUrl()}/api/channels/${from.channelId}/messages/${from.messageId}/forward`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: await authorization(app(), userId),
      },
      body: JSON.stringify({
        targetChannelId,
        clientMsgId,
        ...(note === undefined ? {} : { note }),
      }),
    },
  );
}

describe('forwarding (UL-200)', () => {
  it('copies the text with a link and a note; edits and deletion of the original do not reach it', async () => {
    const world = await arrange();
    const original = await post(world.general, world.bob, 'Release is on Friday');

    const response = await forward(
      world.ada,
      { channelId: world.general, messageId: original.id },
      world.random,
      'FYI',
    );
    expect(response.status).toBe(201);
    const copy = MessageResponse.parse(await response.json());
    expect(copy).toMatchObject({
      channelId: world.random,
      authorId: world.ada,
      body: 'FYI',
      forwarded: {
        messageId: original.id,
        channelId: world.general,
        body: 'Release is on Friday',
        createdAt: original.createdAt,
      },
    });

    expect(
      (await patchMessage(app(), world.general, original.id, 'Release moved', 1, world.bob)).status,
    ).toBe(200);
    expect((await deleteMessage(app(), world.general, original.id, world.bob)).status).toBe(200);

    const page = await fetch(`${await app().getUrl()}/api/channels/${world.random}/messages`, {
      headers: { authorization: await authorization(app(), world.bob) },
    });
    const [stored] = GetMessagesResponse.parse(await page.json()).messages;
    expect(stored?.forwarded?.body).toBe('Release is on Friday');
  });

  it('forwards without a note, and a retry with the same key returns the same copy', async () => {
    const world = await arrange();
    const original = await post(world.general, world.bob, 'hi');
    const key = randomUUIDv7();
    const source = { channelId: world.general, messageId: original.id };
    const first = MessageResponse.parse(
      await (await forward(world.ada, source, world.dm, undefined, key)).json(),
    );
    const retry = MessageResponse.parse(
      await (await forward(world.ada, source, world.dm, undefined, key)).json(),
    );
    expect(first.body).toBe('');
    expect(retry.id).toBe(first.id);
  });

  it('points a forwarded copy forward again at the first original', async () => {
    const world = await arrange();
    const original = await post(world.general, world.bob, 'origin');
    const copy = MessageResponse.parse(
      await (
        await forward(world.ada, { channelId: world.general, messageId: original.id }, world.random)
      ).json(),
    );
    const second = MessageResponse.parse(
      await (
        await forward(world.bob, { channelId: world.random, messageId: copy.id }, world.dm)
      ).json(),
    );
    expect(second.forwarded).toMatchObject({ messageId: original.id, channelId: world.general });
  });

  it('refuses a closed source into a public channel, and allows closed into closed', async () => {
    const world = await arrange();
    const secret = await post(world.secret, world.bob, 'secret plan');
    const fromSecret = { channelId: world.secret, messageId: secret.id };

    const toPublic = await forward(world.ada, fromSecret, world.general);
    expect(toPublic.status).toBe(403);
    expect(await toPublic.json()).toMatchObject({ code: 'message.forward_forbidden' });
    expect((await forward(world.ada, fromSecret, world.dm)).status).toBe(201);

    const dm = await post(world.dm, world.bob, 'just us');
    expect(
      (await forward(world.ada, { channelId: world.dm, messageId: dm.id }, world.general)).status,
    ).toBe(403);
  });

  it('checks access on both sides', async () => {
    const world = await arrange();
    const original = await post(world.general, world.bob, 'hi');
    // carol cannot read the source: not found, nothing about it leaks.
    expect(
      (await forward(world.carol, { channelId: world.general, messageId: original.id }, world.dm))
        .status,
    ).toBe(404);
    // carol is not in the DM either; with a readable source the target is still not found.
    const own = await post(world.dm, world.ada, 'ours');
    expect(
      (await forward(world.bob, { channelId: world.dm, messageId: own.id }, world.secret)).status,
    ).toBe(201);
    await stand.prisma.channelMember.deleteMany({
      where: { channelId: world.secret, userId: world.bob },
    });
    expect(
      (await forward(world.bob, { channelId: world.dm, messageId: own.id }, world.secret)).status,
    ).toBe(404);
  });

  it('refuses a deleted message', async () => {
    const world = await arrange();
    const gone = await post(world.general, world.ada, 'gone');
    await deleteMessage(app(), world.general, gone.id, world.ada);
    expect(
      (await forward(world.ada, { channelId: world.general, messageId: gone.id }, world.random))
        .status,
    ).toBe(404);
  });

  it('keeps no snapshot text once the copy itself is deleted', async () => {
    const world = await arrange();
    const original = await post(world.general, world.bob, 'keep me');
    const copy = MessageResponse.parse(
      await (
        await forward(world.ada, { channelId: world.general, messageId: original.id }, world.random)
      ).json(),
    );
    const response = await deleteMessage(app(), world.random, copy.id, world.ada);
    const tombstone = MessageResponse.parse(await response.json());
    expect(tombstone.forwarded).toBeUndefined();
    const row = await stand.prisma.message.findUnique({ where: { id: copy.id } });
    expect(row?.forwardedBody).toBeNull();
  });
});
