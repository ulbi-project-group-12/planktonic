// UL-460: REST edit/delete → `message:updated` / `message:deleted` to the channel's readers,
// across two app instances in one process (shared Postgres and Redis, Redis Streams adapter
// between them). The readers are read after the commit and the event goes to their live sessions'
// `session:{id}` rooms (ADR-0006 and its amendment).
// Run with `pnpm test:integration`.
import { randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  MessageDeletedEvent,
  MessageNewEvent,
  MessageResponse,
  MessageUpdatedEvent,
} from '@app/contracts';
import { createChannel, deleteMessage, patchMessage, postMessage } from './support/http.js';
import { recordEvents } from './support/events.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], rateLimits: NO_RATE_LIMITS });
const { apps } = stand;

describe('message:updated and message:deleted after commit, across instances', () => {
  it('announces an edit to the author on another replica and to their own socket', async () => {
    const channelId = await createChannel(stand.prisma);
    const posted = await postMessage(apps[0]!, channelId, 'hello');
    expect(posted.status).toBe(201);
    const original = MessageResponse.parse(await posted.json());

    const authorHere = await stand.connect(apps[0]!, 'author-here');
    const readerThere = await stand.connect(apps[1]!, 'reader-there');
    const hereEvents = recordEvents(authorHere, MESSAGE_UPDATED_EVENT, MessageUpdatedEvent.parse);
    const thereEvents = recordEvents(readerThere, MESSAGE_UPDATED_EVENT, MessageUpdatedEvent.parse);

    const response = await patchMessage(
      apps[0]!,
      channelId,
      original.id,
      'edited',
      original.version,
    );
    expect(response.status).toBe(200);
    const updated = MessageResponse.parse(await response.json());

    expect(updated).toMatchObject({
      id: original.id,
      seq: original.seq,
      body: 'edited',
      version: 2,
    });
    expect(updated.editedAt).toEqual(expect.any(String));

    await hereEvents.waitForCount(1);
    await thereEvents.waitForCount(1);
    expect(hereEvents.events).toEqual([{ message: updated }]);
    expect(thereEvents.events).toEqual([{ message: updated }]);
  });

  it('announces a soft delete to the author on another replica and to their own socket', async () => {
    const channelId = await createChannel(stand.prisma);
    const posted = await postMessage(apps[0]!, channelId, 'goodbye');
    expect(posted.status).toBe(201);
    const original = MessageResponse.parse(await posted.json());

    const authorHere = await stand.connect(apps[0]!, 'author-here');
    const readerThere = await stand.connect(apps[1]!, 'reader-there');
    const hereEvents = recordEvents(authorHere, MESSAGE_DELETED_EVENT, MessageDeletedEvent.parse);
    const thereEvents = recordEvents(readerThere, MESSAGE_DELETED_EVENT, MessageDeletedEvent.parse);

    const response = await deleteMessage(apps[0]!, channelId, original.id);
    expect(response.status).toBe(200);
    const tombstone = MessageResponse.parse(await response.json());

    expect(tombstone).toMatchObject({
      id: original.id,
      seq: original.seq,
      body: '',
      version: 2,
      deletedByModerator: false,
    });
    expect(tombstone.deletedAt).toEqual(expect.any(String));
    expect(tombstone.body).not.toContain('goodbye');

    await hereEvents.waitForCount(1);
    await thereEvents.waitForCount(1);
    expect(hereEvents.events).toEqual([{ message: tombstone }]);
    expect(thereEvents.events).toEqual([{ message: tombstone }]);
  });

  it('publishes nothing for a failed edit or delete', async () => {
    const channelId = await createChannel(stand.prisma);
    const posted = await postMessage(apps[0]!, channelId, 'stay');
    expect(posted.status).toBe(201);
    const original = MessageResponse.parse(await posted.json());

    const reader = await stand.connect(apps[1]!, 'reader');
    const updatedEvents = recordEvents(reader, MESSAGE_UPDATED_EVENT, MessageUpdatedEvent.parse);
    const deletedEvents = recordEvents(reader, MESSAGE_DELETED_EVENT, MessageDeletedEvent.parse);

    const stale = await patchMessage(apps[0]!, channelId, original.id, 'stale', 99);
    expect(stale.status).toBe(409);

    const missing = await deleteMessage(apps[0]!, channelId, randomUUIDv7());
    expect(missing.status).toBe(404);

    // Prove nothing was sent with a control event on the same channel.
    const controlPosted = recordEvents(reader, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    const control = await postMessage(apps[0]!, channelId, 'control');
    expect(control.status).toBe(201);
    const controlMessage = MessageResponse.parse(await control.json());

    // Wait for the control message to arrive; if any update/delete snuck through it would be
    // before it.
    await controlPosted.waitForCount(1);
    expect(controlPosted.events[0]?.message.id).toBe(controlMessage.id);
    expect(updatedEvents.events).toEqual([]);
    expect(deletedEvents.events).toEqual([]);
  });
});
