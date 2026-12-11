// UL-249: REST pin/unpin → `pin:added` / `pin:removed` to the channel's readers after the commit,
// across two app instances in one process (shared Postgres and Redis), like `message:updated`
// (UL-460). A no-op (a repeated pin, an unpin of a message that is not pinned) sends nothing.
// Run with `pnpm test:integration`.
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  MessageResponse,
  PIN_ADDED_EVENT,
  PIN_REMOVED_EVENT,
  PinAddedEvent,
  PinRemovedEvent,
  PinResponse,
} from '@app/contracts';
import { authorization, createChannel, postMessage } from './support/http.js';
import { recordEvents } from './support/events.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

async function pinRequest(
  app: INestApplication,
  method: 'PUT' | 'DELETE',
  channelId: string,
  messageId: string,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/channels/${channelId}/pins/${messageId}`, {
    method,
    headers: { authorization: await authorization(app) },
  });
}

async function send(channelId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(apps[0]!, channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

describe('pin:added and pin:removed after commit, across instances', () => {
  it('announces a pin to the pinner here and to a reader on the other replica, once', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await send(channelId, 'pin me');
    const here = await stand.connect(apps[0]!, 'pinner-here');
    const there = await stand.connect(apps[1]!, 'reader-there');
    const hereEvents = recordEvents(here, PIN_ADDED_EVENT, PinAddedEvent.parse);
    const thereEvents = recordEvents(there, PIN_ADDED_EVENT, PinAddedEvent.parse);

    const response = await pinRequest(apps[0]!, 'PUT', channelId, message.id);
    expect(response.status).toBe(200);
    const pin = PinResponse.parse(await response.json());
    // A repeated pin changes nothing and must not announce a second time.
    expect((await pinRequest(apps[1]!, 'PUT', channelId, message.id)).status).toBe(200);

    await hereEvents.waitForCount(1);
    await thereEvents.waitForCount(1);
    // The repeat had its chance to arrive before the unpin below is announced.
    const removedHere = recordEvents(here, PIN_REMOVED_EVENT, PinRemovedEvent.parse);
    const removedThere = recordEvents(there, PIN_REMOVED_EVENT, PinRemovedEvent.parse);
    expect((await pinRequest(apps[0]!, 'DELETE', channelId, message.id)).status).toBe(204);
    await removedHere.waitForCount(1);
    await removedThere.waitForCount(1);
    expect(hereEvents.events).toEqual([{ pin }]);
    expect(thereEvents.events).toEqual([{ pin }]);
  });

  it('announces an unpin with the ids, and nothing for an unpin of an unpinned message', async () => {
    const channelId = await createChannel(stand.prisma);
    const pinned = await send(channelId, 'pinned');
    const loose = await send(channelId, 'never pinned');
    expect((await pinRequest(apps[0]!, 'PUT', channelId, pinned.id)).status).toBe(200);
    const there = await stand.connect(apps[1]!, 'reader-there');
    const removed = recordEvents(there, PIN_REMOVED_EVENT, PinRemovedEvent.parse);

    expect((await pinRequest(apps[0]!, 'DELETE', channelId, loose.id)).status).toBe(204);
    expect((await pinRequest(apps[0]!, 'DELETE', channelId, pinned.id)).status).toBe(204);

    await removed.waitForCount(1);
    expect(removed.events).toEqual([{ channelId, messageId: pinned.id }]);
  });
});
