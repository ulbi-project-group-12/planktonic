// UL-240: `typing`, the first event a client sends. On two app instances (shared Postgres and
// Redis): a reader's `typing` reaches the channel's other readers on both instances, never the
// typist's own sockets; from someone who may not post in the channel it is dropped silently, also
// right after they lost access while still connected. Nothing is stored.
//
// "No event" is proven with a barrier, not a timer: the test waits for the handler of the
// instance that got the event to finish, then that instance sends a debug ping. One instance's
// broadcasts stay in order (see message-new.int-spec.ts), so once the ping has arrived, a relay
// sent before it would have arrived too.
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import { TYPING_EVENT, TypingEvent } from '@app/contracts';
import { DEBUG_EVENT, RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { TypingHandlers } from '../../src/modules/realtime/typing.gateway-handlers.js';
import { recordEvents, waitForEvent, type EventRecorder } from './support/events.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

// The typing limit (UL-417: 1 per 2 s per user) is rate-limit.int-spec.ts's subject; here one
// user sends several `typing` in a row, and each must reach the handler.
const stand = useStand({ instances: ['test-api-1', 'test-api-2'], rateLimits: NO_RATE_LIMITS });
const { apps } = stand;
const one = (): INestApplication => apps[0]!;
const two = (): INestApplication => apps[1]!;

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
  return user.id;
}

/**
 * ada and bob are in project WEB and read `general` (PUBLIC) and their `dm`; carol is in the
 * workspace only, so she reads neither. `secret` is a PRIVATE channel of ada alone.
 */
async function arrange() {
  const [ada, bob, carol] = (await Promise.all(['ada', 'bob', 'carol'].map(createUser))) as [
    string,
    string,
    string,
  ];
  const member = (userId: string) => ({ userId, role: 'MEMBER' as const });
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
  const projectId = team.projects[0]!.id;
  const channel = async (
    type: 'PUBLIC' | 'PRIVATE' | 'DM',
    members: string[] = [],
  ): Promise<string> => {
    const row = await stand.prisma.channel.create({
      data: {
        type,
        name: type === 'DM' ? null : `${type.toLowerCase()}-channel`,
        workspaceId: team.id,
        projectId: type === 'DM' ? null : projectId,
        createdById: ada,
        members: { create: members.map(member) },
      },
      select: { id: true },
    });
    return row.id;
  };
  return {
    ada,
    bob,
    carol,
    projectId,
    general: await channel('PUBLIC'),
    secret: await channel('PRIVATE', [ada]),
    dm: await channel('DM', [ada, bob]),
  };
}

interface Listener {
  client: Socket;
  typing: EventRecorder<TypingEvent>;
}

async function listen(app: INestApplication, label: string, userId: string): Promise<Listener> {
  const client = await stand.connect(app, label, { as: userId });
  return { client, typing: recordEvents(client, TYPING_EVENT, TypingEvent.parse) };
}

/**
 * Sends `typing` from `from` (connected to `app`) and resolves once that instance's handler has
 * finished with it, whatever it decided.
 */
async function sendTyping(app: INestApplication, from: Socket, channelId: string): Promise<void> {
  const handlers = app.get(TypingHandlers);
  const handled = new Promise<void>((resolve) => {
    const original = handlers.handle.bind(handlers);
    const spy = vi.spyOn(handlers, 'handle').mockImplementation(async (socket, payload) => {
      await original(socket, payload);
      spy.mockRestore();
      resolve();
    });
  });
  from.emit(TYPING_EVENT, { channelId });
  await handled;
}

/** The barrier: a debug ping from `app` that every listener has received. */
async function barrier(app: INestApplication, listeners: Listener[]): Promise<void> {
  const pings = listeners.map(({ client }) => waitForEvent(client, DEBUG_EVENT));
  app.get(RealtimeService).emitDebugPing();
  await Promise.all(pings);
}

describe('typing (UL-240)', () => {
  it('reaches the other readers on both instances, never the typist or a non-reader', async () => {
    const world = await arrange();
    const ada = await listen(one(), 'ada', world.ada);
    const adaSecondTab = await listen(two(), 'ada (second tab)', world.ada);
    const bob = await listen(two(), 'bob', world.bob);
    const bobPhone = await listen(one(), 'bob (phone)', world.bob);
    const carol = await listen(two(), 'carol', world.carol);
    const everyone = [ada, adaSecondTab, bob, bobPhone, carol];

    await sendTyping(one(), ada.client, world.general);
    await sendTyping(one(), ada.client, world.dm);
    await barrier(one(), everyone);

    const fromAda = [
      { channelId: world.general, userId: world.ada },
      { channelId: world.dm, userId: world.ada },
    ];
    expect(bob.typing.events).toEqual(fromAda);
    expect(bobPhone.typing.events).toEqual(fromAda);
    expect(ada.typing.events).toEqual([]);
    expect(adaSecondTab.typing.events).toEqual([]);
    expect(carol.typing.events).toEqual([]);
  });

  it('drops typing silently from someone who may not post in the channel', async () => {
    const world = await arrange();
    const ada = await listen(one(), 'ada', world.ada);
    const bob = await listen(two(), 'bob', world.bob);
    const carol = await listen(two(), 'carol', world.carol);
    const errors: unknown[] = [];
    for (const { client } of [bob, carol]) client.on('exception', (error) => errors.push(error));

    // carol is not in the project; bob is not in the private channel.
    await sendTyping(two(), carol.client, world.general);
    await sendTyping(two(), bob.client, world.secret);
    // Malformed payloads are dropped the same way.
    await sendTyping(two(), bob.client, 'general');
    await barrier(two(), [ada, bob, carol]);

    expect(ada.typing.events).toEqual([]);
    expect(bob.typing.events).toEqual([]);
    expect(carol.typing.events).toEqual([]);
    expect(errors).toEqual([]);
    expect(bob.client.connected).toBe(true);
  });

  it('drops typing from a still-connected user right after they lost access', async () => {
    const world = await arrange();
    const ada = await listen(one(), 'ada', world.ada);
    const bob = await listen(two(), 'bob', world.bob);

    await sendTyping(two(), bob.client, world.general);
    await barrier(two(), [ada, bob]);
    expect(ada.typing.events).toEqual([{ channelId: world.general, userId: world.bob }]);

    await stand.prisma.projectMember.deleteMany({
      where: { projectId: world.projectId, userId: world.bob },
    });
    await sendTyping(two(), bob.client, world.general);
    await barrier(two(), [ada, bob]);

    expect(ada.typing.events).toEqual([{ channelId: world.general, userId: world.bob }]);
  });

  it('stores nothing', async () => {
    const world = await arrange();
    const ada = await listen(one(), 'ada', world.ada);
    const bob = await listen(two(), 'bob', world.bob);
    const keysBefore = await stand.redis.keys('*');
    const messagesBefore = await stand.prisma.message.count();

    await sendTyping(one(), ada.client, world.general);
    await barrier(one(), [ada, bob]);

    expect(bob.typing.events).toHaveLength(1);
    expect(await stand.prisma.message.count()).toBe(messagesBefore);
    // The relay touches only the adapter's own stream. The per-user typing counter (UL-417) is
    // the limit's state, and presence (UL-237) records the connections themselves, after the
    // re-check, so it may land after `keysBefore`: neither is something typing stores.
    const added = (await stand.redis.keys('*')).filter((key) => !keysBefore.includes(key));
    expect(
      added.filter(
        (key) =>
          !key.startsWith('socket.io') &&
          !key.startsWith('ratelimit:user:typing:') &&
          !key.startsWith('presence:'),
      ),
    ).toEqual([]);
  });
});
