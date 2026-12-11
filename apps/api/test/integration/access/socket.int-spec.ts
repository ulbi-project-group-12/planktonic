// UL-422: negative access tests for the realtime path and for the permission checks right after a
// removal, on the two-app stand (shared Postgres and Redis, Redis Streams adapter between them).
// The audit table (docs/access-audit.md §3) lists the cells these tests close.
// Run with `pnpm --filter @app/api test:integration test/integration/access`.
//
// "No event" is proven with a control event, never a timer (as in message-new.int-spec.ts): the
// instance that would have emitted the unwanted event then publishes a control event to the
// socket's own user room. One instance's broadcasts stay in order (one XADD stream, read in
// order), so once the control event has arrived, nothing that instance emitted before it can
// still come. A second reader who does get the events shows that they were sent at all.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_REMOVED_EVENT,
  ChannelRemovedEvent,
  ChannelResponseSchema,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  MessageDeletedEvent,
  MessageNewEvent,
  MessageResponse,
  MessageUpdatedEvent,
} from '@app/contracts';
import { RealtimePublisher } from '../../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../../src/core/realtime/rooms.js';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';
import { ProjectRole, WsRole } from '../../../src/generated/prisma/client.js';
import { recordEvents, waitForEvent, type EventRecorder } from '../support/events.js';
import { authorization, deleteMessage, patchMessage, postMessage } from '../support/http.js';
import { useStand } from '../support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;
const one = (): INestApplication => apps[0]!;
const two = (): INestApplication => apps[1]!;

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
 * A fresh workspace owned by the seeded author, with one project WEB. `member` and `reader` are
 * workspace and project members; `peer` is a workspace and project member as well, so it has the
 * same rights as `member` everywhere except in channels it was not invited to (WSTG-ATHZ-02).
 */
async function team() {
  const [member, reader, peer] = await Promise.all([
    createUser('member'),
    createUser('reader'),
    createUser('peer'),
  ]);
  const unique = randomUUID().slice(0, 8);
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member, role: WsRole.MEMBER },
          { userId: reader, role: WsRole.MEMBER },
          { userId: peer, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [DEFAULT_AUTHOR_ID, member, reader, peer].map((userId) => ({
          userId,
          role: ProjectRole.MEMBER,
        })),
      },
    },
  });
  return { workspace, member, reader, peer };
}

/** An authenticated JSON request to `/api{path}` on `app`. */
async function request(
  app: INestApplication,
  userId: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/**
 * A PRIVATE channel of the seeded author (its admin) with `member` and `reader` as channel
 * members. `peer` is in the project but not in the channel.
 */
async function privateChannel() {
  const world = await team();
  const created = await request(
    one(),
    DEFAULT_AUTHOR_ID,
    `/workspaces/${world.workspace.slug}/projects/WEB/channels`,
    { body: { name: 'Secret', type: 'PRIVATE' } },
  );
  expect(created.status).toBe(201);
  const channel = ChannelResponseSchema.parse(await created.json());
  await stand.prisma.channelMember.createMany({
    data: [world.member, world.reader].map((userId) => ({
      channelId: channel.id,
      userId,
      role: 'MEMBER' as const,
    })),
  });
  return { ...world, channel };
}

async function post(app: INestApplication, channelId: string, body: string) {
  const response = await postMessage(app, channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function edit(app: INestApplication, message: MessageResponse, body: string) {
  const response = await patchMessage(app, message.channelId, message.id, body, message.version);
  expect(response.status).toBe(200);
  return MessageResponse.parse(await response.json());
}

async function remove(app: INestApplication, message: MessageResponse) {
  const response = await deleteMessage(app, message.channelId, message.id);
  expect(response.status).toBe(200);
  return MessageResponse.parse(await response.json());
}

/** Every channel message event a socket gets, recorded from now on. */
interface Feed {
  created: EventRecorder<MessageNewEvent>;
  updated: EventRecorder<MessageUpdatedEvent>;
  deleted: EventRecorder<MessageDeletedEvent>;
}

function feedOf(client: Socket): Feed {
  return {
    created: recordEvents(client, MESSAGE_NEW_EVENT, MessageNewEvent.parse),
    updated: recordEvents(client, MESSAGE_UPDATED_EVENT, MessageUpdatedEvent.parse),
    deleted: recordEvents(client, MESSAGE_DELETED_EVENT, MessageDeletedEvent.parse),
  };
}

function controlMessage(): MessageResponse {
  return MessageResponse.parse({
    id: randomUUIDv7(),
    seq: '1',
    channelId: randomUUID(),
    authorId: DEFAULT_AUTHOR_ID,
    clientMsgId: randomUUIDv7(),
    body: 'control',
    createdAt: new Date().toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  });
}

/**
 * Proves that `feed` got nothing from `app` beyond what it already holds: a control
 * `message:updated` from `app` to the user's own room arrives after anything `app` emitted before.
 * `expected` counts what the feed already holds, earlier control events included.
 */
async function expectNothingMoreFrom(
  app: INestApplication,
  userId: string,
  feed: Feed,
  expected: { created: number; updated: number; deleted: number },
): Promise<void> {
  const control = controlMessage();
  app.get(RealtimePublisher).publish(userRoom(userId), MESSAGE_UPDATED_EVENT, { message: control });
  await feed.updated.waitForCount(expected.updated + 1);
  expect(feed.updated.events.at(-1)).toEqual({ message: control });
  expect(feed.updated.events).toHaveLength(expected.updated + 1);
  expect(feed.created.events).toHaveLength(expected.created);
  expect(feed.deleted.events).toHaveLength(expected.deleted);
}

describe('an outsider with an open socket (WSTG-ATHZ-02 over the socket)', () => {
  it('gets no new, edited or deleted message of a private channel, on either instance', async () => {
    const { peer, reader, channel } = await privateChannel();
    // The peer has the same workspace and project roles as the reader, but no channel membership.
    const peerSocket = await stand.connect(two(), 'peer', { as: peer });
    const readerSocket = await stand.connect(two(), 'reader', { as: reader });
    const peerFeed = feedOf(peerSocket);
    const readerFeed = feedOf(readerSocket);

    const posted = await post(one(), channel.id, 'secret');
    const edited = await edit(one(), posted, 'secret, edited');
    const deleted = await remove(one(), edited);

    // The reader on the same instance gets all three: they were sent.
    await readerFeed.created.waitForCount(1);
    await readerFeed.updated.waitForCount(1);
    await readerFeed.deleted.waitForCount(1);
    expect(readerFeed.deleted.events).toEqual([{ message: deleted }]);

    await expectNothingMoreFrom(one(), peer, peerFeed, { created: 0, updated: 0, deleted: 0 });

    const second = await post(two(), channel.id, 'secret from instance 2');
    await edit(two(), second, 'edited on instance 2');
    await expectNothingMoreFrom(two(), peer, peerFeed, { created: 0, updated: 1, deleted: 0 });
  });

  it('cannot join a channel or send into it with events of its own', async () => {
    const { peer, reader, channel } = await privateChannel();
    const peerSocket = await stand.connect(one(), 'peer', { as: peer });
    const readerSocket = await stand.connect(one(), 'reader', { as: reader });
    const peerFeed = feedOf(peerSocket);
    const readerFeed = feedOf(readerSocket);

    // The gateway has no inbound handlers: whatever the client sends, rooms are the server's.
    for (const event of ['join', 'subscribe', 'channel:join']) {
      peerSocket.emit(event, { channelId: channel.id });
      peerSocket.emit(event, channel.id);
    }
    peerSocket.emit(MESSAGE_NEW_EVENT, {
      channelId: channel.id,
      clientMsgId: randomUUIDv7(),
      body: 'sent over the socket',
    });
    peerSocket.emit('message:send', {
      channelId: channel.id,
      clientMsgId: randomUUIDv7(),
      body: 'sent over the socket',
    });

    const posted = await post(one(), channel.id, 'after the attempts');
    await readerFeed.created.waitForCount(1);
    expect(readerFeed.created.events).toEqual([{ message: posted }]);
    await expectNothingMoreFrom(one(), peer, peerFeed, { created: 0, updated: 0, deleted: 0 });

    // Nothing the peer emitted reached the channel: only the author's message is stored.
    expect(
      await stand.prisma.message.findMany({
        where: { channelId: channel.id },
        select: { id: true },
      }),
    ).toEqual([{ id: posted.id }]);
  });
});

describe('removal from a private channel with an open socket on the other instance', () => {
  it('stops edits and deletions too, not only new messages', async () => {
    const { workspace, member, reader, channel } = await privateChannel();
    const before = await post(one(), channel.id, 'before the removal');
    const memberSocket = await stand.connect(two(), 'member', { as: member });
    const readerSocket = await stand.connect(two(), 'reader', { as: reader });
    const memberFeed = feedOf(memberSocket);
    const readerFeed = feedOf(readerSocket);
    const removed = waitForEvent(memberSocket, CHANNEL_REMOVED_EVENT, {
      parse: ChannelRemovedEvent.parse,
    });

    const response = await request(
      one(),
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/channels/${channel.id}/members/${member}`,
      { method: 'DELETE' },
    );
    expect(response.status).toBe(204);
    expect(await removed).toEqual({ channelIds: [channel.id] });

    const edited = await edit(one(), before, 'edited after the removal');
    const deleted = await remove(one(), edited);
    await readerFeed.updated.waitForCount(1);
    await readerFeed.deleted.waitForCount(1);
    expect(readerFeed.updated.events).toEqual([{ message: edited }]);
    expect(readerFeed.deleted.events).toEqual([{ message: deleted }]);
    await expectNothingMoreFrom(one(), member, memberFeed, { created: 0, updated: 0, deleted: 0 });

    const later = await post(two(), channel.id, 'after the removal, instance 2');
    await remove(two(), later);
    await expectNothingMoreFrom(two(), member, memberFeed, { created: 0, updated: 1, deleted: 0 });
  });

  it('refuses the removed member over HTTP at once on both instances', async () => {
    const { workspace, member, channel } = await privateChannel();
    const message = await post(one(), channel.id, 'before the removal');
    const messages = `/channels/${channel.id}/messages`;
    for (const app of [one(), two()]) {
      expect((await request(app, member, messages)).status).toBe(200);
    }

    // Removed through instance 2; the very next request on either instance is refused.
    const response = await request(
      two(),
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/channels/${channel.id}/members/${member}`,
      { method: 'DELETE' },
    );
    expect(response.status).toBe(204);

    for (const app of [one(), two()]) {
      const requests = [
        request(app, member, messages),
        request(app, member, messages, {
          body: { clientMsgId: randomUUIDv7(), body: 'after the removal' },
        }),
        request(app, member, `/workspaces/${workspace.slug}/channels/${channel.id}`),
        request(app, member, `/workspaces/${workspace.slug}/channels/${channel.id}/members`),
        request(app, member, `${messages}/${message.id}`, {
          method: 'PATCH',
          body: { body: 'taken over', version: message.version },
        }),
      ];
      for (const refused of await Promise.all(requests)) {
        expect(refused.status, `${stand.instanceIdOf(app)} ${refused.url}`).toBe(404);
      }
    }
    expect(await stand.prisma.message.count({ where: { channelId: channel.id } })).toBe(1);
  });
});

describe('removal from the workspace (Reference Architecture §4.6: the same flow)', () => {
  it('stops every channel event on an open socket and refuses HTTP on both instances', async () => {
    const { workspace, member, reader, channel } = await privateChannel();
    const general = await request(
      one(),
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/projects/WEB/channels`,
      { body: { name: 'General' } },
    );
    expect(general.status).toBe(201);
    const publicChannel = ChannelResponseSchema.parse(await general.json());
    const before = await post(one(), publicChannel.id, 'before the removal');

    const memberSocket = await stand.connect(one(), 'member', { as: member });
    const readerSocket = await stand.connect(two(), 'reader', { as: reader });
    const memberFeed = feedOf(memberSocket);
    const readerFeed = feedOf(readerSocket);
    const removed = waitForEvent(memberSocket, CHANNEL_REMOVED_EVENT, {
      parse: ChannelRemovedEvent.parse,
    });

    const response = await request(
      two(),
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/members/${member}`,
      { method: 'DELETE' },
    );
    expect(response.status).toBe(204);
    const { channelIds } = await removed;
    expect([...channelIds].sort()).toEqual([channel.id, publicChannel.id].sort());

    // Events from instance 2, where the removal happened, to a socket on instance 1.
    const edited = await edit(two(), before, 'edited after the removal');
    await remove(two(), edited);
    await post(two(), channel.id, 'private, after the removal');
    await readerFeed.updated.waitForCount(1);
    await readerFeed.deleted.waitForCount(1);
    await readerFeed.created.waitForCount(1);
    await expectNothingMoreFrom(two(), member, memberFeed, { created: 0, updated: 0, deleted: 0 });

    for (const app of [one(), two()]) {
      const requests = [
        request(app, member, `/channels/${publicChannel.id}/messages`),
        request(app, member, `/channels/${channel.id}/messages`),
        request(app, member, `/workspaces/${workspace.slug}`),
        request(app, member, `/workspaces/${workspace.slug}/projects/WEB/channels`),
      ];
      for (const refused of await Promise.all(requests)) {
        expect(refused.status, `${stand.instanceIdOf(app)} ${refused.url}`).toBe(404);
      }
    }
  });
});
