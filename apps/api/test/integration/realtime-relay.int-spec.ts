// UL-259: an event the worker publishes through RealtimePublisher (the `rt:relay` publisher)
// reaches the sockets of its room on both api instances, each socket exactly once, and no socket
// outside the room. A message on `rt:relay` that is not a valid contract event reaches nobody.
import { CHANNEL_CHANGED_EVENT, ChannelChangedEvent } from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import { createClient } from 'redis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RT_RELAY_CHANNEL } from '../../src/core/realtime/relay-message.js';
import {
  defaultRelayClientFactory,
  RedisRelayPublisher,
} from '../../src/core/realtime/redis-relay.publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { DEBUG_EVENT, RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { recordEvents, waitForEvent } from './support/events.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const [one, two] = [() => stand.apps[0]!, () => stand.apps[1]!];

const event = ChannelChangedEvent.parse({
  workspaceSlug: 'team',
  channelId: '01936b2e-0000-7000-8000-000000000001',
});

let publisher: RedisRelayPublisher;

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
  return user.id;
}

/** Resolves once the publisher is connected (the api subscriptions are up once the stand is). */
async function connected(): Promise<void> {
  await expect.poll(() => publisher.ready, WAIT).toBe(true);
}

/**
 * Waits until every given socket has received everything sent before: a debug ping emitted after
 * the relay message travels behind it on each instance, so once it arrives, a duplicate or a stray
 * relayed event would already be there.
 */
async function barrier(...clients: Parameters<typeof waitForEvent>[0][]): Promise<void> {
  const pings = clients.map((client) => waitForEvent(client, DEBUG_EVENT));
  // Give the pub/sub message time to reach both subscribers before the barrier is emitted.
  await new Promise((resolve) => setTimeout(resolve, 300));
  one().get(RealtimeService).emitDebugPing();
  await Promise.all(pings);
}

beforeEach(() => {
  const config = new ConfigService({ REDIS_URL: process.env.REDIS_URL });
  publisher = new RedisRelayPublisher(config as never, 'test-worker-1', defaultRelayClientFactory);
});

afterEach(async () => {
  await publisher.onApplicationShutdown();
});

describe('worker → api realtime relay (rt:relay)', () => {
  it('delivers to the room on both instances, once per socket, and to nobody else', async () => {
    const ada = await createUser('ada');
    const bob = await createUser('bob');
    const adaOnOne = await stand.connect(one(), 'ada@1', { as: ada });
    const adaOnTwo = await stand.connect(two(), 'ada@2', { as: ada });
    const bobOnTwo = await stand.connect(two(), 'bob@2', { as: bob });
    const received = {
      adaOnOne: recordEvents<ChannelChangedEvent>(adaOnOne, CHANNEL_CHANGED_EVENT),
      adaOnTwo: recordEvents<ChannelChangedEvent>(adaOnTwo, CHANNEL_CHANGED_EVENT),
      bobOnTwo: recordEvents<ChannelChangedEvent>(bobOnTwo, CHANNEL_CHANGED_EVENT),
    };
    await connected();

    publisher.publish(userRoom(ada), CHANNEL_CHANGED_EVENT, event);

    await received.adaOnOne.waitForCount(1);
    await received.adaOnTwo.waitForCount(1);
    await barrier(adaOnOne, adaOnTwo, bobOnTwo);
    expect(received.adaOnOne.events).toEqual([event]);
    expect(received.adaOnTwo.events).toEqual([event]);
    expect(received.bobOnTwo.events).toEqual([]);
  });

  it('drops what is not a contract event for a personal room', async () => {
    const ada = await createUser('ada');
    const adaOnOne = await stand.connect(one(), 'ada@1', { as: ada });
    const adaOnTwo = await stand.connect(two(), 'ada@2', { as: ada });
    const recorders = [adaOnOne, adaOnTwo].map((client) =>
      recordEvents(client, CHANNEL_CHANGED_EVENT),
    );
    const others = [adaOnOne, adaOnTwo].map((client) => recordEvents(client, 'evil:event'));
    const raw = createClient({ url: process.env.REDIS_URL });
    await raw.connect();
    try {
      const garbage = [
        'not json',
        JSON.stringify({ v: 1, target: { room: userRoom(ada) }, event: 'evil:event', payload: {} }),
        JSON.stringify({
          v: 1,
          target: { room: userRoom(ada) },
          event: CHANNEL_CHANGED_EVENT,
          payload: { channelId: 'nope' },
        }),
        JSON.stringify({
          v: 1,
          target: { room: 'debug' },
          event: CHANNEL_CHANGED_EVENT,
          payload: event,
        }),
        JSON.stringify({
          v: 2,
          target: { room: userRoom(ada) },
          event: CHANNEL_CHANGED_EVENT,
          payload: event,
        }),
      ];
      for (const message of garbage) await raw.publish(RT_RELAY_CHANNEL, message);
    } finally {
      raw.destroy();
    }

    await barrier(adaOnOne, adaOnTwo);
    for (const recorder of [...recorders, ...others]) expect(recorder.events).toEqual([]);
  });

  it('refuses a payload that breaks the contract before it leaves the worker', async () => {
    const ada = await createUser('ada');
    const adaOnOne = await stand.connect(one(), 'ada@1', { as: ada });
    const received = recordEvents(adaOnOne, CHANNEL_CHANGED_EVENT);
    await connected();

    publisher.publish(userRoom(ada), CHANNEL_CHANGED_EVENT, { channelId: 'nope' } as never);

    await barrier(adaOnOne);
    expect(received.events).toEqual([]);
  });
});
