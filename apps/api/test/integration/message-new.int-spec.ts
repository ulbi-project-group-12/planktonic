// UL-127: REST send → `message:new` in the channel room, across two app instances in one process
// (shared Postgres and Redis, Redis Streams adapter between them). Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, not a timer: the instance that would have emitted
// the unwanted event then emits a wanted one to the same room. One instance's broadcasts stay in
// order: socket.io-adapter's ClusterAdapter awaits each XADD on one Redis connection before the
// next, and receivers XREAD the single stream in order. So once the wanted event has arrived, the
// unwanted one can no longer come.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelResponseSchema,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
} from '@app/contracts';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { channelRoom } from '../../src/core/realtime/rooms.js';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { recordEvents, waitForEvent, type EventRecorder } from './support/events.js';
import { authorization, createChannel, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

/**
 * The gateway joins rooms in connection middleware, so by `connect` the socket must already be in
 * the room. No polling: a client cannot poll either, and its catch-up starts on `connect`.
 */
function expectInRoom(app: INestApplication, client: Socket, channelId: string): void {
  const { server } = app.get(RealtimeGateway);
  expect(server.sockets.adapter.rooms.get(channelRoom(channelId))?.has(client.id ?? '')).toBe(true);
}

interface Listener {
  client: Socket;
  events: EventRecorder<MessageNewEvent>;
}

/**
 * A fresh channel with one recording client on each instance ("A" on 1, "B" on 2), both already
 * in its room. `prefix` keeps the labels apart when a test makes more than one channel.
 */
async function channelWithListeners(
  prefix = '',
): Promise<{ channelId: string; on: [Listener, Listener] }> {
  const channelId = await createChannel(stand.prisma);
  const on = (await Promise.all(
    apps.slice(0, 2).map(async (app, index) => {
      const client = await stand.connect(app, `${prefix}${index === 0 ? 'A' : 'B'}`);
      expectInRoom(app, client, channelId);
      return { client, events: recordEvents(client, MESSAGE_NEW_EVENT, MessageNewEvent.parse) };
    }),
  )) as [Listener, Listener];
  return { channelId, on };
}

function bySeq(events: readonly MessageNewEvent[]): MessageNewEvent[] {
  return [...events].sort((a, b) => Number(BigInt(a.message.seq) - BigInt(b.message.seq)));
}

/** Waits for exactly `expected.length` events and checks them, in arrival order. */
async function expectEvents(listener: Listener, expected: MessageResponse[]): Promise<void> {
  await listener.events.waitForCount(expected.length);
  expect(listener.events.events).toEqual(expected.map((message) => ({ message })));
}

/**
 * A fresh workspace owned by the seeded author with one project WEB: `member` is in the project,
 * `workspaceOnly` only in the workspace.
 */
async function teamWithProject() {
  const unique = randomUUID().slice(0, 8);
  const member = await stand.prisma.user.create({
    data: { name: 'member', email: `member-${unique}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
  const workspaceOnly = await stand.prisma.user.create({
    data: { name: 'workspace-only', email: `ws-${unique}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: workspaceOnly.id, role: WsRole.MEMBER },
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
    },
    select: { key: true },
  });
  return { workspace, project, member, workspaceOnly };
}

/** An authenticated JSON request to `/api{path}` on instance 1. */
async function request(
  userId: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return fetch(`${await apps[0]!.getUrl()}/api${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(apps[0]!, userId),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function createChannelOverHttp(
  slug: string,
  key: string,
  body: { name: string; type?: 'PUBLIC' | 'PRIVATE' },
) {
  const created = await request(DEFAULT_AUTHOR_ID, `/workspaces/${slug}/projects/${key}/channels`, {
    body,
  });
  expect(created.status).toBe(201);
  return ChannelResponseSchema.parse(await created.json());
}

function inRoom(app: INestApplication, client: Socket, channelId: string): boolean {
  const { server } = app.get(RealtimeGateway);
  return server.sockets.adapter.rooms.get(channelRoom(channelId))?.has(client.id ?? '') ?? false;
}

/**
 * Proves the listener got nothing: a control message sent to a room the listener is in arrives,
 * and the recorder holds only it. Events travel through one adapter stream in order.
 */
async function expectNothingBefore(
  events: EventRecorder<MessageNewEvent>,
  controlChannelId: string,
): Promise<void> {
  const control = MessageResponse.parse(
    await (await postMessage(apps[0]!, controlChannelId, 'control')).json(),
  );
  await events.waitForCount(1);
  expect(events.events).toEqual([{ message: control }]);
}

describe('message:new after commit, across instances', () => {
  // The UL-132 acceptance test: user A on instance 1 sends, user B on instance 2 receives.
  it('A on instance 1 sends, B on instance 2 receives message:new', async () => {
    const channelId = await createChannel(stand.prisma);
    const a = await stand.connect(apps[0]!, 'A');
    const b = await stand.connect(apps[1]!, 'B');
    expectInRoom(apps[0]!, a, channelId);
    expectInRoom(apps[1]!, b, channelId);
    const received = waitForEvent(b, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
    // The sender's own socket gets the event too (decision recorded in the UL-127 PR): the
    // client merges it with the POST response by `id`.
    const echoed = waitForEvent(a, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
    const onB = recordEvents(b, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

    const response = await postMessage(apps[0]!, channelId, 'hello across instances');

    expect(response.status).toBe(201);
    const message = MessageResponse.parse(await response.json());
    expect(message.seq).toBe('1');
    expect(await received).toEqual({ message });
    expect(await echoed).toEqual({ message });

    // Exactly once: a control message from the same instance comes right after, nothing between.
    const control = MessageResponse.parse(
      await (await postMessage(apps[0]!, channelId, 'control')).json(),
    );
    await onB.waitForCount(2);
    expect(onB.events).toEqual([{ message }, { message: control }]);
  });

  it('publishes nothing when the transaction rolls back after the insert', async () => {
    const { channelId, on } = await channelWithListeners();
    const [, remote] = on;
    const prismaService = apps[0]!.get(PrismaService);
    const transaction = prismaService.$transaction.bind(prismaService) as (
      fn: (tx: unknown) => Promise<unknown>,
    ) => Promise<unknown>;
    let inserted = false;
    // The real repository runs its UPDATE + INSERT; the callback then throws, so Postgres rolls
    // both back. Only the next transaction is affected.
    vi.spyOn(prismaService, '$transaction').mockImplementationOnce(((
      fn: (tx: unknown) => Promise<unknown>,
    ) =>
      transaction(async (tx) => {
        await fn(tx);
        inserted = true;
        throw new Error('fail after insert');
      })) as never);

    const failed = await postMessage(apps[0]!, channelId, 'rolled back');
    expect(failed.status).toBe(500);
    expect(inserted).toBe(true);
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(0);

    // Control event from the same instance and room: the next message, which reuses seq 1.
    const control = await postMessage(apps[0]!, channelId, 'control');
    expect(control.status).toBe(201);
    const message = MessageResponse.parse(await control.json());
    expect(message.seq).toBe('1');
    await expectEvents(remote, [message]);
  });

  it('publishes nothing for a retry with the same clientMsgId, on either instance', async () => {
    const { channelId, on } = await channelWithListeners();
    const [sender, remote] = on;
    const key = randomUUIDv7();

    const first = await postMessage(apps[0]!, channelId, 'once', key);
    expect(first.status).toBe(201);
    const message = MessageResponse.parse(await first.json());
    // The lost-response retry may land on either replica; both find the stored row.
    for (const app of apps.slice(0, 2)) {
      const retry = await postMessage(app, channelId, 'once', key);
      expect(retry.status).toBe(201);
      expect(MessageResponse.parse(await retry.json())).toEqual(message);
    }

    // Control events from both instances. Each instance's broadcasts stay in order, so once both
    // controls are in, a stray retry event from either instance would already have arrived. The
    // two instances' events may interleave, hence the sort by seq.
    const controls: MessageResponse[] = [];
    for (const app of apps.slice(0, 2)) {
      const control = await postMessage(app, channelId, 'control');
      controls.push(MessageResponse.parse(await control.json()));
    }
    expect(controls.map((control) => control.seq)).toEqual(['2', '3']);
    const expected = [message, ...controls].map((m) => ({ message: m }));
    for (const listener of [remote, sender]) {
      expect(bySeq(await listener.events.waitForCount(expected.length))).toEqual(expected);
    }
  });

  it('routes by the stored channel id when the path spells the uuid in upper case', async () => {
    const { channelId, on } = await channelWithListeners();
    const [, remote] = on;

    const response = await postMessage(apps[0]!, channelId.toUpperCase(), 'shouty path');
    expect(response.status).toBe(201);
    const message = MessageResponse.parse(await response.json());
    expect(message.channelId).toBe(channelId);
    await expectEvents(remote, [message]);
  });

  it('publishes nothing for a channel that does not exist', async () => {
    const { channelId, on } = await channelWithListeners();
    const [, remote] = on;

    // No socket can be in a missing channel's room, so watch the publisher itself as well.
    const publish = vi.spyOn(apps[0]!.get(RealtimeService), 'publish');
    try {
      const missing = await postMessage(apps[0]!, randomUUID(), 'nowhere');
      expect(missing.status).toBe(404);
      expect(publish).not.toHaveBeenCalled();

      const control = await postMessage(apps[0]!, channelId, 'control');
      const message = MessageResponse.parse(await control.json());
      expect(publish).toHaveBeenCalledExactlyOnceWith(channelRoom(channelId), MESSAGE_NEW_EVENT, {
        message,
      });
      await expectEvents(remote, [message]);
    } finally {
      publish.mockRestore();
    }
  });

  it('keeps events of different channels in their own rooms', async () => {
    const first = await channelWithListeners('first-');
    const second = await channelWithListeners('second-');
    const remote = apps[1]!.get(RealtimeGateway).server;
    // Each listener socket joined every channel that existed when it connected, so the second
    // channel's sockets are in both rooms and the first channel's only in the first.
    expect(
      remote.sockets.adapter.rooms.get(channelRoom(second.channelId))?.has(first.on[1].client.id!),
    ).toBeFalsy();

    const response = await postMessage(apps[0]!, second.channelId, 'second only');
    const message = MessageResponse.parse(await response.json());
    const control = await postMessage(apps[0]!, first.channelId, 'first');
    const firstMessage = MessageResponse.parse(await control.json());

    await expectEvents(first.on[1], [firstMessage]);
    // The second channel's listener is in both rooms, so it sees both, in send order.
    await expectEvents(second.on[1], [message, firstMessage]);
  });

  it('joins sockets that were already open when their channel is created', async () => {
    const { workspace, project, member, workspaceOnly } = await teamWithProject();

    // Every socket connects before the channel exists, so none has its room from the handshake.
    const author = await stand.connect(apps[0]!, 'author', { as: DEFAULT_AUTHOR_ID });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const outsideProject = await stand.connect(apps[1]!, 'workspace-only', {
      as: workspaceOnly.id,
    });

    const channel = await createChannelOverHttp(workspace.slug, project.key, { name: 'General' });

    const echoed = waitForEvent(author, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
    const received = waitForEvent(memberSocket, MESSAGE_NEW_EVENT, {
      parse: MessageNewEvent.parse,
    });
    const posted = await postMessage(
      apps[0]!,
      channel.id,
      'after the room join',
      '019a8f00-0000-7000-8000-000000000001',
    );
    expect(posted.status).toBe(201);
    const message = MessageResponse.parse(await posted.json());
    expect(await received).toEqual({ message });
    expect(await echoed).toEqual({ message });

    // The workspace member who is not in the project never enters the room, on either instance.
    expectInRoom(apps[0]!, author, channel.id);
    expectInRoom(apps[1]!, memberSocket, channel.id);
    for (const app of apps.slice(0, 2)) {
      const { server } = app.get(RealtimeGateway);
      expect(
        server.sockets.adapter.rooms.get(channelRoom(channel.id))?.has(outsideProject.id!),
      ).toBeFalsy();
    }
  });
  it('joins an open socket when its user accepts a private channel invite', async () => {
    const { workspace, project, member } = await teamWithProject();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const channel = await createChannelOverHttp(workspace.slug, project.key, {
      name: 'Secret',
      type: 'PRIVATE',
    });
    // Only the creator reads a new private channel.
    expect(inRoom(apps[1]!, memberSocket, channel.id)).toBe(false);

    const byId = `/workspaces/${workspace.slug}/channels/${channel.id}`;
    const invited = await request(DEFAULT_AUTHOR_ID, `${byId}/invites`, {
      body: { recipientId: member.id },
    });
    expect(invited.status).toBe(201);
    const { id: inviteId } = (await invited.json()) as { id: string };
    expect(
      (await request(member.id, `${byId}/invites/${inviteId}/accept`, { body: {} })).status,
    ).toBe(200);

    await vi.waitFor(() => {
      expect(inRoom(apps[1]!, memberSocket, channel.id)).toBe(true);
    });
    const received = waitForEvent(memberSocket, MESSAGE_NEW_EVENT, {
      parse: MessageNewEvent.parse,
    });
    const message = MessageResponse.parse(
      await (await postMessage(apps[0]!, channel.id, 'welcome')).json(),
    );
    expect(await received).toEqual({ message });
  });

  it('takes an open socket out of a private channel room when its user is removed', async () => {
    const { workspace, project, member } = await teamWithProject();
    const channel = await createChannelOverHttp(workspace.slug, project.key, {
      name: 'Secret',
      type: 'PRIVATE',
    });
    const general = await createChannelOverHttp(workspace.slug, project.key, { name: 'General' });
    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: member.id, role: 'MEMBER' },
    });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    expectInRoom(apps[1]!, memberSocket, channel.id);

    const removed = await request(
      DEFAULT_AUTHOR_ID,
      // Upper case on purpose: rooms are case-sensitive, UUIDs are not.
      `/workspaces/${workspace.slug}/channels/${channel.id.toUpperCase()}/members/${member.id.toUpperCase()}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(204);
    await vi.waitFor(() => {
      expect(inRoom(apps[1]!, memberSocket, channel.id)).toBe(false);
    });
    // Still in the public channel of the project.
    expectInRoom(apps[1]!, memberSocket, general.id);

    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    expect((await postMessage(apps[0]!, channel.id, 'after removal')).status).toBe(201);
    await expectNothingBefore(events, general.id);
  });

  it('takes an open socket out of every channel room when its user leaves the workspace', async () => {
    const { workspace, project, member } = await teamWithProject();
    const general = await createChannelOverHttp(workspace.slug, project.key, { name: 'General' });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    expectInRoom(apps[1]!, memberSocket, general.id);
    // On the same instance as the member: once it has the message, the member would have it too.
    const authorSocket = await stand.connect(apps[1]!, 'author');

    const removed = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/members/${member.id}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(204);
    await vi.waitFor(() => {
      expect(inRoom(apps[1]!, memberSocket, general.id)).toBe(false);
    });

    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const authorEvents = recordEvents(authorSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    expect((await postMessage(apps[0]!, general.id, 'after removal')).status).toBe(201);
    await authorEvents.waitForCount(1);
    expect(events.events).toEqual([]);
  });
});
