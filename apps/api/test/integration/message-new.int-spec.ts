// UL-127/UL-185: REST send → `message:new` to the channel's readers, across two app instances in
// one process (shared Postgres and Redis, Redis Streams adapter between them). The readers are
// read after the commit and the event goes to their live sessions' `session:{id}` rooms (ADR-0006
// and its amendment), so neither a user whose access ended nor a revoked session gets a later
// message, whatever rooms their socket is in.
// Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, not a timer: the instance that would have emitted
// the unwanted event then emits a wanted one to the same socket. One instance's broadcasts stay in
// order: socket.io-adapter's ClusterAdapter awaits each XADD on one Redis connection before the
// next, and receivers XREAD the single stream in order. So once the wanted event has arrived, the
// unwanted one can no longer come.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Env } from '../../src/core/config/env.js';
import type { Socket } from 'socket.io-client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  CHANNEL_UPDATED_EVENT,
  ChannelChangedEvent,
  ChannelRemovedEvent,
  ChannelUpdatedEvent,
  ChannelDetailsResponseSchema,
  ChannelResponseSchema,
  CreateInviteResponseSchema,
  DIRECT_MESSAGES_CHANGED_EVENT,
  DirectMessagesChangedEvent,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
  OpenDirectMessageResponseSchema,
} from '@app/contracts';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { sessionRoom, userRoom } from '../../src/core/realtime/rooms.js';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { AccessTokenVerifier } from '../../src/modules/auth/access-token.verifier.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { recordEvents, waitForEvent, type EventRecorder } from './support/events.js';
import { accessToken, authorization, createChannel, postMessage } from './support/http.js';
import { keptByRecheck } from './support/recheck.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], rateLimits: NO_RATE_LIMITS });
const { apps } = stand;

// The timer could close the socket that one test below leaves open with an ended session.
const sessionCheck = vi
  .spyOn(RealtimeService.prototype, 'startSessionCheck')
  .mockReturnValue(undefined);
afterAll(() => {
  sessionCheck.mockRestore();
});

interface Listener {
  client: Socket;
  events: EventRecorder<MessageNewEvent>;
}

/**
 * A fresh channel with one recording client on each instance ("A" on 1, "B" on 2), both signed in
 * as its reader. `prefix` keeps the labels apart when a test makes more than one channel.
 */
async function channelWithListeners(
  prefix = '',
): Promise<{ channelId: string; on: [Listener, Listener] }> {
  const channelId = await createChannel(stand.prisma);
  const on = (await Promise.all(
    apps.slice(0, 2).map(async (app, index) => {
      const client = await stand.connect(app, `${prefix}${index === 0 ? 'A' : 'B'}`);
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
    data: {
      emailVerifiedAt: new Date(),
      name: 'member',
      email: `member-${unique}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  const workspaceOnly = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'workspace-only',
      email: `ws-${unique}@users.invalid`,
      passwordHash: '!',
    },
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

/**
 * Proves `client` got no `message:new` from `events` beyond `expected`: a control event from the
 * same instance to the client's own user room arrives after anything that instance sent before.
 */
async function expectOnly(
  app: INestApplication,
  client: Socket,
  userId: string,
  events: EventRecorder<MessageNewEvent>,
  expected: MessageResponse[],
): Promise<void> {
  const control = MessageResponse.parse({
    id: randomUUIDv7(),
    seq: '1',
    channelId: randomUUID(),
    authorId: DEFAULT_AUTHOR_ID,
    clientMsgId: randomUUIDv7(),
    body: `control for ${client.id ?? ''}`,
    createdAt: new Date().toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  });
  app.get(RealtimePublisher).publish(userRoom(userId), MESSAGE_NEW_EVENT, { message: control });
  await events.waitForCount(expected.length + 1);
  expect(events.events).toEqual([...expected, control].map((message) => ({ message })));
}

/** A private channel of the seeded author in a fresh team, with `member` as a channel member. */
async function privateChannelWithMember() {
  const team = await teamWithProject();
  const channel = await createChannelOverHttp(team.workspace.slug, team.project.key, {
    name: 'Secret',
    type: 'PRIVATE',
  });
  await stand.prisma.channelMember.create({
    data: { channelId: channel.id, userId: team.member.id, role: 'MEMBER' },
  });
  return { ...team, channel };
}

function removeFromChannel(slug: string, channelId: string, userId: string) {
  return request(DEFAULT_AUTHOR_ID, `/workspaces/${slug}/channels/${channelId}/members/${userId}`, {
    method: 'DELETE',
  });
}

async function post(channelId: string, body: string, app = apps[0]!): Promise<MessageResponse> {
  const response = await postMessage(app, channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

/** A session of `userId` with its access token and a refresh token for `/auth/logout`. */
async function openSession(userId: string) {
  const app = apps[0]!;
  const token = await accessToken(app, userId);
  const { sid } = app.get(JwtService).decode<{ sid: string }>(token);
  const refreshSecret = app
    .get(ConfigService<Env, true>)
    .get('JWT_REFRESH_SECRET', { infer: true });
  const refreshToken = app
    .get(JwtService)
    .sign({ sub: userId, sid, jti: randomUUID() }, { secret: refreshSecret, expiresIn: '1d' });
  return { token, sid, refreshToken };
}

/** `POST /auth/logout` on instance 1 with the session's refresh cookie. */
async function logout(refreshToken: string): Promise<Response> {
  return fetch(`${await apps[0]!.getUrl()}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie: `refresh_token=${encodeURIComponent(refreshToken)}` },
  });
}

describe('message:new after commit, across instances', () => {
  it('announces a new direct message to both participants and delivers its messages across replicas', async () => {
    const { workspace, member, workspaceOnly } = await teamWithProject();
    const author = await stand.connect(apps[0]!, 'author');
    const peer = await stand.connect(apps[1]!, 'peer', { as: member.id });
    const other = await stand.connect(apps[1]!, 'other', { as: workspaceOnly.id });
    const authorChanges = recordEvents(
      author,
      DIRECT_MESSAGES_CHANGED_EVENT,
      DirectMessagesChangedEvent.parse,
    );
    const peerChanges = recordEvents(
      peer,
      DIRECT_MESSAGES_CHANGED_EVENT,
      DirectMessagesChangedEvent.parse,
    );
    const otherChanges = recordEvents(
      other,
      DIRECT_MESSAGES_CHANGED_EVENT,
      DirectMessagesChangedEvent.parse,
    );
    const peerMessages = recordEvents(peer, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const otherMessages = recordEvents(other, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

    const path = `/workspaces/${workspace.slug}/direct-messages`;
    const opened = await request(DEFAULT_AUTHOR_ID, path, { body: { userId: member.id } });
    expect(opened.status).toBe(200);
    const { channelId } = OpenDirectMessageResponseSchema.parse(await opened.json());
    await authorChanges.waitForCount(1);
    await peerChanges.waitForCount(1);
    expect(authorChanges.events).toEqual([{ workspaceSlug: workspace.slug, channelId }]);
    expect(peerChanges.events).toEqual(authorChanges.events);

    const message = await post(channelId, 'private conversation across instances');
    await peerMessages.waitForCount(1);
    expect(peerMessages.events).toEqual([{ message }]);
    apps[0]!
      .get(RealtimePublisher)
      .publish(
        userRoom(workspaceOnly.id),
        DIRECT_MESSAGES_CHANGED_EVENT,
        DirectMessagesChangedEvent.parse({ workspaceSlug: 'control', channelId }),
      );
    await otherChanges.waitForCount(1);
    expect(otherChanges.events).toEqual([{ workspaceSlug: 'control', channelId }]);
    expect(otherMessages.events).toEqual([]);
  });

  it('tells the other participant of a DM when its peer leaves the workspace and comes back', async () => {
    const { workspace, member, workspaceOnly } = await teamWithProject();
    const path = `/workspaces/${workspace.slug}/direct-messages`;
    const opened = await request(DEFAULT_AUTHOR_ID, path, { body: { userId: member.id } });
    expect(opened.status).toBe(200);
    const { channelId } = OpenDirectMessageResponseSchema.parse(await opened.json());
    // A DM of the author the member is not in: it must not be announced.
    const unrelated = await request(DEFAULT_AUTHOR_ID, path, {
      body: { userId: workspaceOnly.id },
    });
    expect(unrelated.status).toBe(200);

    // The author's tab is on the other replica than the requests.
    const author = await stand.connect(apps[1]!, 'author');
    const leaver = await stand.connect(apps[1]!, 'leaver', { as: member.id });
    const authorChanges = recordEvents(
      author,
      DIRECT_MESSAGES_CHANGED_EVENT,
      DirectMessagesChangedEvent.parse,
    );
    const leaverChanges = recordEvents(
      leaver,
      DIRECT_MESSAGES_CHANGED_EVENT,
      DirectMessagesChangedEvent.parse,
    );
    const changed = { workspaceSlug: workspace.slug, channelId };
    const peerOf = async () => {
      const response = await request(
        DEFAULT_AUTHOR_ID,
        `/workspaces/${workspace.slug}/channels/${channelId}`,
      );
      expect(response.status).toBe(200);
      return ChannelDetailsResponseSchema.parse(await response.json()).directMessagePeer;
    };
    expect(await peerOf()).toMatchObject({ userId: member.id, active: true });

    const removed = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/members/${member.id}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(204);
    await authorChanges.waitForCount(1);
    expect(authorChanges.events).toEqual([changed]);
    // What the author's tab refetches on that event: the DM is read-only now.
    expect(await peerOf()).toMatchObject({ userId: member.id, active: false });
    // The removed member no longer reads the DM, so the event skips them; a control event from
    // the same instance proves nothing came before it.
    const control = DirectMessagesChangedEvent.parse({ workspaceSlug: 'control', channelId });
    apps[0]!
      .get(RealtimePublisher)
      .publish(userRoom(member.id), DIRECT_MESSAGES_CHANGED_EVENT, control);
    await leaverChanges.waitForCount(1);
    expect(leaverChanges.events).toEqual([control]);

    const invited = await request(DEFAULT_AUTHOR_ID, `/workspaces/${workspace.slug}/invites`, {
      body: { role: 'MEMBER' },
    });
    expect(invited.status).toBe(201);
    const { token } = CreateInviteResponseSchema.parse(await invited.json());
    const accepted = await request(member.id, '/invites/accept', { body: { token } });
    expect(accepted.status).toBe(200);
    await authorChanges.waitForCount(2);
    expect(authorChanges.events).toEqual([changed, changed]);
    // Back in the workspace, the member reads the DM again and is told as well.
    await leaverChanges.waitForCount(2);
    expect(leaverChanges.events).toEqual([control, changed]);
    expect(await peerOf()).toMatchObject({ userId: member.id, active: true });
  });

  // The UL-132 acceptance test: user A on instance 1 sends, user B on instance 2 receives.
  it('A on instance 1 sends, B on instance 2 receives message:new', async () => {
    const channelId = await createChannel(stand.prisma);
    const a = await stand.connect(apps[0]!, 'A');
    const b = await stand.connect(apps[1]!, 'B');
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

    // A missing channel has no readers, so watch the publisher itself as well.
    const publish = vi.spyOn(apps[0]!.get(RealtimeService), 'publishToChannel');
    try {
      const missing = await postMessage(apps[0]!, randomUUID(), 'nowhere');
      expect(missing.status).toBe(404);
      expect(publish).not.toHaveBeenCalled();

      const control = await postMessage(apps[0]!, channelId, 'control');
      const message = MessageResponse.parse(await control.json());
      expect(publish).toHaveBeenCalledExactlyOnceWith(channelId, MESSAGE_NEW_EVENT, { message });
      await expectEvents(remote, [message]);
    } finally {
      publish.mockRestore();
    }
  });

  it('delivers a new channel to sockets opened before it existed, and only to its readers', async () => {
    const { workspace, project, member, workspaceOnly } = await teamWithProject();
    // Every socket connects before the channel exists.
    const author = await stand.connect(apps[0]!, 'author', { as: DEFAULT_AUTHOR_ID });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const outsideProject = await stand.connect(apps[1]!, 'workspace-only', {
      as: workspaceOnly.id,
    });
    const outsideEvents = recordEvents(outsideProject, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

    const channel = await createChannelOverHttp(workspace.slug, project.key, { name: 'General' });
    const echoed = waitForEvent(author, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
    const received = waitForEvent(memberSocket, MESSAGE_NEW_EVENT, {
      parse: MessageNewEvent.parse,
    });
    const message = await post(channel.id, 'after the channel appeared');
    expect(await received).toEqual({ message });
    expect(await echoed).toEqual({ message });

    // The workspace member who is not in the project gets nothing.
    await expectOnly(apps[0]!, outsideProject, workspaceOnly.id, outsideEvents, []);
  });

  it('delivers a private channel to a user from the moment they accept its invite', async () => {
    const { workspace, project, member } = await teamWithProject();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const channel = await createChannelOverHttp(workspace.slug, project.key, {
      name: 'Secret',
      type: 'PRIVATE',
    });
    const before = await post(channel.id, 'before the invite');

    const byId = `/workspaces/${workspace.slug}/channels/${channel.id}`;
    const invited = await request(DEFAULT_AUTHOR_ID, `${byId}/invites`, {
      body: { recipientId: member.id },
    });
    expect(invited.status).toBe(201);
    const { id: inviteId } = (await invited.json()) as { id: string };
    const accepted = await request(member.id, `${byId}/invites/${inviteId}/accept`, { body: {} });
    expect(accepted.status).toBe(200);

    const after = await post(channel.id, 'welcome');
    expect(before.seq).toBe('1');
    await expectOnly(apps[0]!, memberSocket, member.id, events, [after]);
  });

  it('never delivers a later private message to a removed member, and tells them', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const removedEvent = waitForEvent(memberSocket, CHANNEL_REMOVED_EVENT, {
      parse: ChannelRemovedEvent.parse,
    });
    const before = await post(channel.id, 'still a member');

    // Upper case on purpose: UUIDs are case-insensitive, the event's ids are not.
    expect(
      (await removeFromChannel(workspace.slug, channel.id.toUpperCase(), member.id.toUpperCase()))
        .status,
    ).toBe(204);
    expect(await removedEvent).toEqual({ channelIds: [channel.id] });

    await post(channel.id, 'after the removal', apps[0]);
    await post(channel.id, 'after the removal, other instance', apps[1]);
    await expectOnly(apps[0]!, memberSocket, member.id, events, [before]);
    await expectOnly(apps[1]!, memberSocket, member.id, events, [
      before,
      events.events[1]!.message,
    ]);
  });

  it('tells a member on the other instance that their channel role changed (UL-464)', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const changed = waitForEvent(memberSocket, CHANNEL_CHANGED_EVENT, {
      parse: ChannelChangedEvent.parse,
    });

    const promoted = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/channels/${channel.id}/members/${member.id}`,
      { method: 'PATCH', body: { role: 'ADMIN' } },
    );
    expect(promoted.status).toBe(204);
    expect(await changed).toEqual({ workspaceSlug: workspace.slug, channelId: channel.id });
  });

  it('tells a reader on the other instance that the channel was renamed and archived (UL-465)', async () => {
    const team = await teamWithProject();
    const channel = await createChannelOverHttp(team.workspace.slug, team.project.key, {
      name: 'General',
    });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: team.member.id });
    const updated = waitForEvent(memberSocket, CHANNEL_UPDATED_EVENT, {
      parse: ChannelUpdatedEvent.parse,
    });

    const renamed = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${team.workspace.slug}/channels/${channel.id}`,
      { method: 'PATCH', body: { name: 'Renamed' } },
    );
    expect(renamed.status).toBe(200);
    expect(await updated).toEqual({
      workspaceSlug: team.workspace.slug,
      channelId: channel.id,
    });

    const archivedNotice = waitForEvent(memberSocket, CHANNEL_UPDATED_EVENT, {
      parse: ChannelUpdatedEvent.parse,
    });
    const archived = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${team.workspace.slug}/channels/${channel.id}`,
      { method: 'PATCH', body: { archived: true } },
    );
    expect(archived.status).toBe(200);
    // An archived channel keeps its readers: the member still gets the event.
    expect(await archivedNotice).toEqual({
      workspaceSlug: team.workspace.slug,
      channelId: channel.id,
    });
  });

  it('tells a member who leaves a private channel and stops delivering its messages', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const removedEvent = waitForEvent(memberSocket, CHANNEL_REMOVED_EVENT, {
      parse: ChannelRemovedEvent.parse,
    });
    const before = await post(channel.id, 'before leaving');
    await events.waitForCount(1);

    const left = await request(
      member.id,
      `/workspaces/${workspace.slug}/channels/${channel.id.toUpperCase()}/leave`,
      { method: 'POST' },
    );
    expect(left.status).toBe(204);
    expect(await removedEvent).toEqual({ channelIds: [channel.id] });

    await post(channel.id, 'after leaving', apps[0]);
    await expectOnly(apps[0]!, memberSocket, member.id, events, [before]);
    const firstControl = events.events[1]!.message;

    await post(channel.id, 'after leaving, other instance', apps[1]);
    await expectOnly(apps[1]!, memberSocket, member.id, events, [before, firstControl]);
  });

  it('does not deliver to a socket whose handshake raced the removal', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    // The handshake and the removal run at the same time; whichever finishes first, the socket
    // must not get the channel's later messages.
    const [memberSocket, removed] = await Promise.all([
      stand.connect(apps[1]!, 'member', { as: member.id }),
      removeFromChannel(workspace.slug, channel.id, member.id),
    ]);
    expect(removed.status).toBe(204);
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

    await post(channel.id, 'after the removal');
    await expectOnly(apps[0]!, memberSocket, member.id, events, []);
  });

  it('does not deliver through a stale channel room joined after the removal', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    expect((await removeFromChannel(workspace.slug, channel.id, member.id)).status).toBe(204);

    // A late or duplicated join, as a delayed adapter publish from the old design would apply it:
    // the socket ends up in a channel-named room on both instances. Nothing sends to such rooms.
    for (const app of apps.slice(0, 2)) {
      app
        .get(RealtimeGateway)
        .server.in(userRoom(member.id))
        .socketsJoin([`channel:${channel.id}`]);
    }
    await waitFor(() => {
      const { server } = apps[1]!.get(RealtimeGateway);
      expect(server.sockets.adapter.rooms.get(`channel:${channel.id}`)?.size).toBe(1);
    });

    await post(channel.id, 'after the stale join');
    await expectOnly(apps[0]!, memberSocket, member.id, events, []);
  });

  it('does not deliver to a member removed while Redis publishes were failing', async () => {
    const { workspace, member, channel } = await privateChannelWithMember();
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const authorSocket = await stand.connect(apps[1]!, 'author', { as: DEFAULT_AUTHOR_ID });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const removedEvents = recordEvents(memberSocket, CHANNEL_REMOVED_EVENT);

    // Instance 1 cannot publish to the stream while the member is removed through it: the
    // `channel:removed` it sends is lost (at most once), and so would any room change be.
    const adapter = apps[0]!.get(RealtimeGateway).server.of('/').adapter as unknown as {
      doPublish: (message: unknown) => Promise<string>;
    };
    const failing = vi
      .spyOn(adapter, 'doPublish')
      .mockRejectedValue(new Error('redis publish failed'));
    try {
      expect((await removeFromChannel(workspace.slug, channel.id, member.id)).status).toBe(204);
    } finally {
      failing.mockRestore();
    }

    // Redis is back. The member still gets nothing; the author, still a reader, does.
    const authorGot = waitForEvent(authorSocket, MESSAGE_NEW_EVENT, {
      parse: MessageNewEvent.parse,
    });
    const message = await post(channel.id, 'after the outage');
    expect(await authorGot).toEqual({ message });
    await expectOnly(apps[0]!, memberSocket, member.id, events, []);
    expect(removedEvents.events).toEqual([]);
  });

  it('never delivers a later message to a member removed from the workspace, and tells them', async () => {
    const { workspace, project, member } = await teamWithProject();
    const general = await createChannelOverHttp(workspace.slug, project.key, { name: 'General' });
    // A private channel the member never had: the event must not name (or reveal) it.
    await createChannelOverHttp(workspace.slug, project.key, { name: 'Board', type: 'PRIVATE' });
    const memberSocket = await stand.connect(apps[1]!, 'member', { as: member.id });
    const events = recordEvents(memberSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const removedEvent = waitForEvent(memberSocket, CHANNEL_REMOVED_EVENT, {
      parse: ChannelRemovedEvent.parse,
    });

    const removed = await request(
      DEFAULT_AUTHOR_ID,
      `/workspaces/${workspace.slug}/members/${member.id}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(204);
    expect(await removedEvent).toEqual({ channelIds: [general.id] });

    await post(general.id, 'after the removal');
    await expectOnly(apps[0]!, memberSocket, member.id, events, []);
  });

  it('disconnects the sockets of a session that logs out, on both instances', async () => {
    const { member } = await teamWithProject();
    const session = await openSession(member.id);
    const onOne = await stand.connect(apps[0]!, 'member here', { token: session.token });
    const onTwo = await stand.connect(apps[1]!, 'member there', { token: session.token });
    const other = await stand.connect(apps[1]!, 'member, other session', { as: member.id });
    const gone = [onOne, onTwo].map(
      (client) =>
        new Promise<string>((resolve) => {
          client.once('disconnect', resolve);
        }),
    );

    expect((await logout(session.refreshToken)).status).toBeLessThan(300);

    expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect']);
    expect(other.connected).toBe(true);
  });

  it('drops a socket whose session is revoked during its handshake, and sends it nothing', async () => {
    const { member, channel } = await privateChannelWithMember();
    const session = await openSession(member.id);
    const other = await stand.connect(apps[1]!, 'member, other session', { as: member.id });
    const otherGot = waitForEvent(other, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });

    // The revocation lands while instance 2's middleware runs, right after it accepted the token:
    // the revoke commits, and its disconnect, applied on instance 2 before the socket is
    // registered (Socket.IO registers it only after the middleware), finds nothing to disconnect.
    const verifier = apps[1]!.get(AccessTokenVerifier);
    const verify = verifier.verify.bind(verifier);
    let revoked = false;
    const spy = vi.spyOn(verifier, 'verify').mockImplementation(async (token) => {
      const result = await verify(token);
      if (!revoked && result?.sessionId === session.sid) {
        revoked = true;
        await stand.prisma.session.update({
          where: { id: session.sid },
          data: { revokedAt: new Date() },
        });
        // Only the synchronous local pass: the adapter's own pass is applied after its XADD and
        // could find the socket registered by then, hiding the gap this test is about.
        apps[1]!.get(RealtimeGateway).server.local.in(sessionRoom(session.sid)).disconnectSockets();
      }
      return result;
    });
    let client: Socket;
    try {
      client = await stand.connect(apps[1]!, 'member, revoked mid-handshake', {
        token: session.token,
      });
      expect(revoked).toBe(true);
      // The check after registration finds the revoked session and disconnects the socket.
      await waitFor(() => {
        expect(client.connected).toBe(false);
      });
    } finally {
      spy.mockRestore();
    }

    // Whatever happened to the socket, its session is not a recipient any more.
    const events = recordEvents(client, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const message = await post(channel.id, 'after the revocation');
    expect(await otherGot).toEqual({ message });
    expect(events.events).toEqual([]);
  });

  it(
    'sends nothing more to a session revoked while Redis publishes were failing',
    async () => {
      const { member, channel } = await privateChannelWithMember();
      const session = await openSession(member.id);
      const revokedSocket = await stand.connect(apps[1]!, 'member, revoked', {
        token: session.token,
      });
      await keptByRecheck(apps[1]!, revokedSocket);
      const other = await stand.connect(apps[1]!, 'member, other session', { as: member.id });
      const events = recordEvents(revokedSocket, MESSAGE_NEW_EVENT, MessageNewEvent.parse);

      // Instance 1 cannot publish while the session logs out through it, so the disconnect never
      // reaches instance 2 (the adapter does not retry it).
      const adapter = apps[0]!.get(RealtimeGateway).server.of('/').adapter as unknown as {
        doPublish: (message: unknown) => Promise<string>;
      };
      const failing = vi.spyOn(adapter, 'doPublish').mockRejectedValue(new Error('publish failed'));
      try {
        expect((await logout(session.refreshToken)).status).toBeLessThan(300);
      } finally {
        failing.mockRestore();
      }
      expect(revokedSocket.connected).toBe(true);

      // Redis is back: the member's other session gets the message, the revoked one nothing.
      const otherGot = waitForEvent(other, MESSAGE_NEW_EVENT, { parse: MessageNewEvent.parse });
      const message = await post(channel.id, 'after the revocation');
      expect(await otherGot).toEqual({ message });
      await expectOnly(apps[0]!, revokedSocket, member.id, events, []);
    },
    caseTimeout(3),
  );
});
