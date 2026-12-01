// UL-184: the socket handshake on two app instances (shared Postgres and Redis). The server
// refuses a socket without a valid access token and puts an accepted one into `user:{id}` and the
// `channel:{id}` rooms of the channels its user may read, from the database. Nothing a client
// sends picks a room.
//
// "No event" is proven with a control event, not a timer (see message-new.int-spec.ts): one
// instance's broadcasts stay in order, so once its later ping has arrived, nothing earlier is
// still on its way.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { io, type Socket } from 'socket.io-client';
import { describe, expect, it } from 'vitest';
import { MESSAGE_NEW_EVENT, MessageNewEvent } from '@app/contracts';
import type { Env } from '../../src/core/config/env.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { channelRoom, userRoom } from '../../src/core/realtime/rooms.js';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway.js';
import {
  DEBUG_EVENT,
  DEBUG_ROOM,
  RealtimeService,
} from '../../src/modules/realtime/realtime.service.js';
import {
  recordEvents,
  waitForDisconnect,
  waitForEvent,
  waitForReconnect,
} from './support/events.js';
import { accessToken } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;
const one = (): INestApplication => apps[0]!;
const two = (): INestApplication => apps[1]!;

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: { name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
  return user.id;
}

/**
 * Who may read what (ADR-0002 §4):
 *
 * | Channel   | Kind                          | ada | bob | carol | dave |
 * | --------- | ----------------------------- | --- | --- | ----- | ---- |
 * | `general` | PUBLIC in the project         | yes | yes | no    | no   |
 * | `secret`  | PRIVATE in the project        | yes | no  | no    | no   |
 * | `dm`      | DM of ada and bob             | yes | yes | no    | no   |
 * | `foreign` | PUBLIC in dave's workspace    | no  | no  | no    | yes  |
 * | `stale`   | PUBLIC in a workspace ada left | no  | no  | no    | yes  |
 *
 * carol is in the workspace but not in the project. For `stale` ada still has her project
 * membership row, but no workspace membership any more.
 */
async function arrange() {
  const [ada, bob, carol, dave] = await Promise.all(
    ['ada', 'bob', 'carol', 'dave'].map(createUser),
  );
  const member = (userId: string | undefined) => ({ userId: userId!, role: 'MEMBER' as const });

  const team = await stand.prisma.workspace.create({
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
  const other = await stand.prisma.workspace.create({
    data: {
      name: 'other',
      slug: 'other',
      members: { create: [member(dave)] },
      projects: {
        // ada's row here is what a removal from the workspace leaves behind.
        create: { key: 'OPS', name: 'ops', members: { create: [member(dave), member(ada)] } },
      },
    },
    include: { projects: { select: { id: true } } },
  });

  const channel = async (
    name: string,
    data: {
      type: 'PUBLIC' | 'PRIVATE' | 'DM';
      workspaceId: string;
      projectId?: string;
      members?: (string | undefined)[];
    },
  ): Promise<string> => {
    const { members = [], type, ...rest } = data;
    const row = await stand.prisma.channel.create({
      data: {
        ...rest,
        type,
        name: type === 'DM' ? null : name,
        createdById: ada!,
        members: { create: members.map(member) },
      },
      select: { id: true },
    });
    return row.id;
  };
  const inTeam = { workspaceId: team.id, projectId: team.projects[0]!.id };
  const inOther = { workspaceId: other.id, projectId: other.projects[0]!.id };

  return {
    ada: ada!,
    bob: bob!,
    carol: carol!,
    dave: dave!,
    projectId: inTeam.projectId,
    general: await channel('general', { type: 'PUBLIC', ...inTeam }),
    secret: await channel('secret', { type: 'PRIVATE', ...inTeam, members: [ada] }),
    dm: await channel('dm', { type: 'DM', workspaceId: team.id, members: [ada, bob] }),
    foreign: await channel('foreign', { type: 'PUBLIC', ...inOther }),
    stale: await channel('stale', { type: 'PUBLIC', ...inOther }),
  };
}

/** The rooms the server holds for `client`, without the socket's own id room. */
function roomsOf(app: INestApplication, client: Socket): Set<string> {
  const socket = app.get(RealtimeGateway).server.sockets.sockets.get(client.id ?? '');
  if (!socket) throw new Error('The server has no such socket');
  const rooms = new Set(socket.rooms);
  rooms.delete(socket.id);
  return rooms;
}

function rooms(userId: string, channelIds: string[]): Set<string> {
  // NODE_ENV=test: every socket is also in the diagnostic room.
  return new Set([userRoom(userId), ...channelIds.map(channelRoom), DEBUG_ROOM]);
}

function socketCount(): number {
  return apps.reduce((sum, app) => sum + app.get(RealtimeGateway).server.sockets.sockets.size, 0);
}

/** A `message:new` payload whose body says which room it was sent to. */
function eventFor(room: string): MessageNewEvent {
  return {
    message: {
      id: randomUUIDv7(),
      seq: '1',
      channelId: randomUUID(),
      authorId: randomUUID(),
      clientMsgId: randomUUIDv7(),
      body: room,
      createdAt: new Date().toISOString(),
    },
  };
}

describe('socket handshake: the access token', () => {
  async function signed(claims: object, options: object = {}): Promise<string> {
    const secret = one()
      .get(ConfigService<Env, true>)
      .get('JWT_ACCESS_SECRET', { infer: true });
    return one()
      .get(JwtService)
      .signAsync(claims, { secret, expiresIn: '15m', ...options });
  }

  async function session(userId: string, data: object = {}): Promise<string> {
    const row = await stand.prisma.session.create({
      data: {
        userId,
        refreshTokenHash: 'integration-test',
        expiresAt: new Date(Date.now() + 60_000),
        ...data,
      },
      select: { id: true },
    });
    return row.id;
  }

  it('refuses a socket without a token, on either instance', async () => {
    for (const app of apps) {
      const error = await stand.refused(app, 'guest', { token: null });
      expect(error.message).toBe('Unauthorized');
      expect(error.data).toEqual({ code: 'auth.unauthorized' });
    }
    expect(socketCount()).toBe(0);
  });

  it('refuses a token that is malformed, forged, expired or of the wrong kind', async () => {
    const userId = await createUser('ada');
    const claims = { sub: userId, sid: await session(userId) };
    const refreshSecret = one()
      .get(ConfigService<Env, true>)
      .get('JWT_REFRESH_SECRET', { infer: true });
    const tokens = {
      empty: '',
      garbage: 'not-a-jwt',
      forged: await signed(claims, { secret: 'somebody-elses-secret-somebody-elses-secret' }),
      expired: await signed(claims, { expiresIn: '-1s' }),
      // A refresh token is signed with its own secret, so it is no access token.
      refresh: await signed(claims, { secret: refreshSecret }),
      unsigned: `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
        JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + 600 }),
      ).toString('base64url')}.`,
    };

    for (const [name, token] of Object.entries(tokens)) {
      const error = await stand.refused(two(), name, { token });
      expect(error.data, name).toEqual({ code: 'auth.unauthorized' });
    }
    expect(socketCount()).toBe(0);
    // The same claims with the right signature are let in: only the token was wrong above.
    await stand.connect(two(), 'valid', { token: await signed(claims) });
  });

  it('refuses a valid signature whose session or account is gone', async () => {
    const [ada, bob, carol] = await Promise.all(['ada', 'bob', 'carol'].map(createUser));
    const tokens = {
      'revoked session': await signed({
        sub: ada,
        sid: await session(ada!, { revokedAt: new Date() }),
      }),
      'expired session': await signed({
        sub: ada,
        sid: await session(ada!, { expiresAt: new Date(Date.now() - 1_000) }),
      }),
      'unknown session': await signed({ sub: ada, sid: randomUUID() }),
      "another user's session": await signed({ sub: ada, sid: await session(bob!) }),
      'deactivated account': await signed({ sub: carol, sid: await session(carol!) }),
    };
    await stand.prisma.user.update({ where: { id: carol }, data: { deactivatedAt: new Date() } });

    for (const [name, token] of Object.entries(tokens)) {
      const error = await stand.refused(one(), name, { token });
      expect(error.data, name).toEqual({ code: 'auth.unauthorized' });
    }
    expect(socketCount()).toBe(0);
  });

  // What the web client relies on (apps/web/src/shared/api/socket.ts): socket.io-client gives up
  // on a refused socket, and the same socket connects on the next connect() with whatever its
  // `auth` function returns then.
  it('lets a refused client in on its next connect() with a fresh token', async () => {
    const ada = await createUser('ada');
    const expired = await signed({ sub: ada, sid: await session(ada) }, { expiresIn: '-1s' });
    let token = expired;
    const client = io(await one().getUrl(), {
      autoConnect: false,
      transports: ['websocket'],
      forceNew: true,
      auth: (send) => {
        send({ token });
      },
    });
    try {
      const outcome = (): Promise<unknown> =>
        new Promise((resolve) => {
          client.once('connect', () => {
            resolve('connected');
          });
          client.once('connect_error', (error: Error & { data?: unknown }) => {
            resolve(error.data);
          });
        });

      const first = outcome();
      client.connect();
      expect(await first).toEqual({ code: 'auth.unauthorized' });
      // Not retried by socket.io: without the client's own connect() it would stay like this.
      expect(client.active).toBe(false);

      token = await accessToken(one(), ada);
      const second = outcome();
      client.connect();
      expect(await second).toBe('connected');
      const socket = one()
        .get(RealtimeGateway)
        .server.sockets.sockets.get(client.id ?? '');
      expect(socket?.data).toEqual({ userId: ada, sessionId: expect.any(String) as string });
    } finally {
      client.removeAllListeners();
      client.disconnect();
    }
  });

  it('accepts a session opened on the other instance', async () => {
    const ada = await createUser('ada');
    const client = await stand.connect(two(), 'ada', { token: await accessToken(one(), ada) });
    expect(roomsOf(two(), client)).toEqual(rooms(ada, []));
  });
});

describe('socket handshake: rooms by membership', () => {
  it('joins user:{id} and exactly the readable channel:{id} rooms, on both instances', async () => {
    const world = await arrange();
    const { ada, bob, carol, dave } = world;

    const sockets = {
      ada: await stand.connect(one(), 'ada', { as: ada }),
      bob: await stand.connect(two(), 'bob', { as: bob }),
      carol: await stand.connect(two(), 'carol', { as: carol }),
      dave: await stand.connect(one(), 'dave', { as: dave }),
    };

    expect(roomsOf(one(), sockets.ada)).toEqual(
      rooms(ada, [world.general, world.secret, world.dm]),
    );
    expect(roomsOf(two(), sockets.bob)).toEqual(rooms(bob, [world.general, world.dm]));
    expect(roomsOf(two(), sockets.carol)).toEqual(rooms(carol, []));
    expect(roomsOf(one(), sockets.dave)).toEqual(rooms(dave, [world.foreign, world.stale]));
  });

  it('ignores every room a client names in the handshake', async () => {
    const world = await arrange();
    const client = await stand.connect(two(), 'carol', { as: world.carol });
    // What a hostile client could try: socket.io has no client-side join, and the gateway
    // registers no event that would do it (`ClientToServerEvents` is empty).
    client.emit('join', channelRoom(world.secret));
    client.emit('subscribe', { room: channelRoom(world.secret) });
    // The barrier comes back through the same connection, after the two packets above.
    const barrier = waitForEvent(client, DEBUG_EVENT);
    two().get(RealtimeService).emitDebugPing();
    await barrier;

    expect(roomsOf(two(), client)).toEqual(rooms(world.carol, []));
  });

  it('delivers a room event only to its members, from instance 1 to both instances', async () => {
    const world = await arrange();
    const { ada, bob, carol, dave } = world;
    const clients = {
      ada: await stand.connect(one(), 'ada', { as: ada }),
      // Two sockets of one user on different instances: both are in user:{bob}.
      bob: await stand.connect(two(), 'bob', { as: bob }),
      bobPhone: await stand.connect(one(), 'bob (second device)', { as: bob }),
      carol: await stand.connect(two(), 'carol', { as: carol }),
      dave: await stand.connect(one(), 'dave', { as: dave }),
    };
    const names = Object.keys(clients) as (keyof typeof clients)[];
    const recorders = Object.fromEntries(
      names.map((name) => [
        name,
        recordEvents(clients[name], MESSAGE_NEW_EVENT, MessageNewEvent.parse),
      ]),
    );
    const pings = names.map((name) => waitForEvent(clients[name], DEBUG_EVENT));

    const publisher = one().get(RealtimePublisher);
    const sent = [
      channelRoom(world.general),
      channelRoom(world.secret),
      channelRoom(world.dm),
      channelRoom(world.foreign),
      userRoom(bob),
      userRoom(carol),
    ];
    for (const room of sent) publisher.publish(room, MESSAGE_NEW_EVENT, eventFor(room));
    // The control event, from the same instance to every socket: after it nothing sent above is
    // still on its way.
    one().get(RealtimeService).emitDebugPing();
    await Promise.all(pings);

    const got = (name: keyof typeof clients): string[] =>
      recorders[name]!.events.map((event) => event.message.body);
    expect(got('ada')).toEqual([
      channelRoom(world.general),
      channelRoom(world.secret),
      channelRoom(world.dm),
    ]);
    const forBob = [channelRoom(world.general), channelRoom(world.dm), userRoom(bob)];
    expect(got('bob')).toEqual(forBob);
    expect(got('bobPhone')).toEqual(forBob);
    expect(got('carol')).toEqual([userRoom(carol)]);
    expect(got('dave')).toEqual([channelRoom(world.foreign)]);
  });

  it('reads the membership again on every reconnect', async () => {
    const world = await arrange();
    const { bob } = world;
    const link = await stand.link(two());
    const client = await stand.connect(two(), 'bob', { as: bob, through: link });
    expect(roomsOf(two(), client)).toEqual(rooms(bob, [world.general, world.dm]));

    const gone = waitForDisconnect(client);
    link.drop();
    await gone;
    // While bob is away he is added to the private channel and loses the DM.
    await stand.prisma.channelMember.create({
      data: { channelId: world.secret, userId: bob, role: 'MEMBER' },
    });
    await stand.prisma.channelMember.delete({
      where: { channelId_userId: { channelId: world.dm, userId: bob } },
    });
    const back = waitForReconnect(client);
    link.restore();
    await back;

    expect(roomsOf(two(), client)).toEqual(rooms(bob, [world.general, world.secret]));
  });
});
