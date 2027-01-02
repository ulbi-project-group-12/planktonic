// Pinned messages against a real, migrated Postgres (UL-248). Run with `pnpm test:integration`.
//
// Access cases from ADR-0002: anyone who can read an active channel pins and unpins (§7); a
// channel the caller cannot read is 404, as for any invisible resource (П-4); an archived channel
// still shows its pins but refuses changes with 403 (П-3).
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  GetPinsResponse,
  MessageResponse,
  PinResponse,
  PINS_PER_CHANNEL_MAX,
} from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  authorization,
  createChannel,
  deleteMessage,
  postMessage,
  postReply,
} from './support/http.js';
import { raceUnderChannelLock } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

function app(): INestApplication {
  return stand.apps[0]!;
}

async function pinsUrl(channelId: string, messageId?: string): Promise<string> {
  const suffix = messageId === undefined ? '' : `/${messageId}`;
  return `${await app().getUrl()}/api/channels/${channelId}/pins${suffix}`;
}

async function pin(channelId: string, messageId: string, userId = DEFAULT_AUTHOR_ID) {
  return fetch(await pinsUrl(channelId, messageId), {
    method: 'PUT',
    headers: { authorization: await authorization(app(), userId) },
  });
}

async function unpin(channelId: string, messageId: string, userId = DEFAULT_AUTHOR_ID) {
  return fetch(await pinsUrl(channelId, messageId), {
    method: 'DELETE',
    headers: { authorization: await authorization(app(), userId) },
  });
}

async function listPins(channelId: string, userId = DEFAULT_AUTHOR_ID) {
  return fetch(await pinsUrl(channelId), {
    headers: { authorization: await authorization(app(), userId) },
  });
}

async function pinnedIds(channelId: string): Promise<string[]> {
  const response = await listPins(channelId);
  expect(response.status).toBe(200);
  return GetPinsResponse.parse(await response.json()).pins.map((item) => item.messageId);
}

async function send(channelId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(app(), channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

/** An active user of the channel's workspace, in its project only when `projectMember`. */
async function createUser(channelId: string, projectMember: boolean): Promise<string> {
  const userId = randomUUIDv7();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  await stand.prisma.user.create({
    data: {
      id: userId,
      name: 'it-pins-user',
      email: `it-pins-${userId}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { userId, workspaceId: channel.workspaceId, role: 'MEMBER' },
  });
  if (projectMember) {
    await stand.prisma.projectMember.create({
      data: { userId, projectId: channel.projectId!, role: 'MEMBER' },
    });
  }
  return userId;
}

describe('pins against Postgres', () => {
  it('a reader pins a message, sees it in the list, and unpins it', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await send(channelId, 'remember this');

    const pinned = await pin(channelId, message.id);
    expect(pinned.status).toBe(200);
    expect(PinResponse.parse(await pinned.json())).toMatchObject({
      channelId,
      messageId: message.id,
      pinnedById: DEFAULT_AUTHOR_ID,
      message: { id: message.id, body: 'remember this' },
    });
    expect(await pinnedIds(channelId)).toEqual([message.id]);

    const removed = await unpin(channelId, message.id);
    expect(removed.status).toBe(204);
    expect(await pinnedIds(channelId)).toEqual([]);
    // Unpinning again is no error.
    expect((await unpin(channelId, message.id)).status).toBe(204);
  });

  it("any reader may pin someone else's message, and the list is the newest pin first", async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await send(channelId, 'first');
    const second = await send(channelId, 'second');
    const member = await createUser(channelId, true);

    expect((await pin(channelId, second.id, member)).status).toBe(200);
    expect((await pin(channelId, first.id, member)).status).toBe(200);

    expect(await pinnedIds(channelId)).toEqual([first.id, second.id]);
  });

  it('pinning twice, also in parallel, keeps one pin with its first author and time', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await send(channelId, 'once');
    const original = PinResponse.parse(await (await pin(channelId, message.id)).json());
    const member = await createUser(channelId, true);

    const again = await Promise.all(
      Array.from({ length: 5 }, () => pin(channelId, message.id, member)),
    );

    expect(again.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
    const answers = await Promise.all(
      again.map(async (response) => PinResponse.parse(await response.json())),
    );
    for (const answer of answers) {
      expect(answer).toMatchObject({
        pinnedById: DEFAULT_AUTHOR_ID,
        pinnedAt: original.pinnedAt,
      });
    }
    expect(await stand.prisma.pin.count({ where: { channelId } })).toBe(1);
  });

  it('someone who cannot read the channel can neither pin, unpin nor list: 404', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await send(channelId, 'internal');
    expect((await pin(channelId, message.id)).status).toBe(200);
    const outsider = await createUser(channelId, false);

    const denied = await pin(channelId, message.id, outsider);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'channel.not_found' });
    expect((await unpin(channelId, message.id, outsider)).status).toBe(404);
    expect((await listPins(channelId, outsider)).status).toBe(404);
    expect(await pinnedIds(channelId)).toEqual([message.id]);
  });

  it('an archived channel keeps showing its pins and refuses changes with 403', async () => {
    const channelId = await createChannel(stand.prisma);
    const pinnedMessage = await send(channelId, 'pinned before the archive');
    const other = await send(channelId, 'not pinned');
    expect((await pin(channelId, pinnedMessage.id)).status).toBe(200);
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const refused = await pin(channelId, other.id);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'pin.forbidden' });
    expect((await unpin(channelId, pinnedMessage.id)).status).toBe(403);
    expect(await pinnedIds(channelId)).toEqual([pinnedMessage.id]);
  });

  it('a message of another channel or a missing one is 404 message.not_found', async () => {
    const channelId = await createChannel(stand.prisma);
    const otherChannelId = await createChannel(stand.prisma);
    const foreign = await send(otherChannelId, 'elsewhere');

    const crossChannel = await pin(channelId, foreign.id);
    expect(crossChannel.status).toBe(404);
    expect(await crossChannel.json()).toMatchObject({ code: 'message.not_found' });
    expect((await pin(channelId, randomUUID())).status).toBe(404);
    expect(await stand.prisma.pin.count()).toBe(0);
  });

  it('a thread reply is not a channel message: pinning it is 404 message.not_found', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await send(channelId, 'root');
    const response = await postReply(app(), channelId, root.id, 'in the thread');
    expect(response.status).toBe(201);
    const { id: replyId } = (await response.json()) as { id: string };

    const pinned = await pin(channelId, replyId);
    expect(pinned.status).toBe(404);
    expect(await pinned.json()).toMatchObject({ code: 'message.not_found' });
    expect(await stand.prisma.pin.count()).toBe(0);
  });

  it('a deleted message leaves the list, and a tombstone cannot be pinned', async () => {
    const channelId = await createChannel(stand.prisma);
    const kept = await send(channelId, 'kept');
    const doomed = await send(channelId, 'doomed');
    expect((await pin(channelId, kept.id)).status).toBe(200);
    expect((await pin(channelId, doomed.id)).status).toBe(200);

    expect((await deleteMessage(app(), channelId, doomed.id)).status).toBe(200);

    expect(await pinnedIds(channelId)).toEqual([kept.id]);
    expect(await stand.prisma.pin.count({ where: { messageId: doomed.id } })).toBe(0);
    const tombstone = await pin(channelId, doomed.id);
    expect(tombstone.status).toBe(404);
    expect(await tombstone.json()).toMatchObject({ code: 'message.not_found' });
  });

  it.each([
    { name: 'deleting', method: 'DELETE', path: '', status: 200, pins: 0 },
    { name: 'replying to', method: 'POST', path: '/replies', status: 201, pins: 1 },
  ])(
    '$name a message while someone pins it: both succeed, no deadlock (UL-895)',
    async ({ method, path, status, pins }) => {
      const channelId = await createChannel(stand.prisma);
      const message = await send(channelId, 'pinned right now');
      const reader = await createUser(channelId, true);
      const url = `${await app().getUrl()}/api/channels/${channelId}/messages/${message.id}${path}`;
      const headers = {
        'content-type': 'application/json',
        authorization: await authorization(app()),
      };
      const body = JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'reply' });

      const { write, other } = await raceUnderChannelLock(
        stand.prisma,
        DEFAULT_AUTHOR_ID,
        () => fetch(url, { method, headers, ...(method === 'POST' && { body }) }),
        () => pin(channelId, message.id, reader),
      );

      expect({ write: write.status, pin: other.status }).toEqual({ write: status, pin: 200 });
      expect(await stand.prisma.pin.count({ where: { messageId: message.id } })).toBe(pins);
    },
    caseTimeout(2),
  );

  it('a malformed message id is a validation error', async () => {
    const channelId = await createChannel(stand.prisma);

    const response = await pin(channelId, 'not-a-uuid');

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'validation.failed' });
  });
});

describe('the most pins of a channel (UL-920)', () => {
  /** `count` messages of the channel, the first `pinned` of them pinned, written past the api. */
  async function seed(channelId: string, count: number, pinned: number): Promise<string[]> {
    const ids = Array.from({ length: count }, () => randomUUIDv7());
    await stand.prisma.message.createMany({
      data: ids.map((id, index) => ({
        id,
        channelId,
        seq: BigInt(index + 1),
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUIDv7(),
        body: 'seeded',
        bodyText: 'seeded',
      })),
    });
    await stand.prisma.pin.createMany({
      data: ids
        .slice(0, pinned)
        .map((messageId) => ({ channelId, messageId, pinnedById: DEFAULT_AUTHOR_ID })),
    });
    return ids;
  }
  const held = (channelId: string) => stand.prisma.pin.count({ where: { channelId } });

  it('refuses one more with 409, keeps re-pinning a success, and an unpin frees a place', async () => {
    const channelId = await createChannel(stand.prisma);
    const ids = await seed(channelId, PINS_PER_CHANNEL_MAX + 1, PINS_PER_CHANNEL_MAX);
    const [pinned, last] = [ids[0]!, ids[PINS_PER_CHANNEL_MAX]!];

    const refused = await pin(channelId, last);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'pin.limit_reached',
      params: { maximum: PINS_PER_CHANNEL_MAX },
    });
    expect(await held(channelId)).toBe(PINS_PER_CHANNEL_MAX);
    expect((await pin(channelId, pinned)).status).toBe(200);

    expect((await unpin(channelId, pinned)).status).toBe(204);
    expect((await pin(channelId, last)).status).toBe(200);
    expect(await held(channelId)).toBe(PINS_PER_CHANNEL_MAX);
  });

  it('gives the last place to one of two pins at once', async () => {
    const channelId = await createChannel(stand.prisma);
    const ids = await seed(channelId, PINS_PER_CHANNEL_MAX + 1, PINS_PER_CHANNEL_MAX - 1);

    const answers = await Promise.all(ids.slice(-2).map((id) => pin(channelId, id)));

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await held(channelId)).toBe(PINS_PER_CHANNEL_MAX);
  });

  it('lists every pin of a channel that already holds more, and takes no new one', async () => {
    const channelId = await createChannel(stand.prisma);
    const over = PINS_PER_CHANNEL_MAX + 20;
    const ids = await seed(channelId, over + 1, over);

    expect(await pinnedIds(channelId)).toHaveLength(over);
    expect((await pin(channelId, ids[over]!)).status).toBe(409);
    expect(await held(channelId)).toBe(over);
  });
});
