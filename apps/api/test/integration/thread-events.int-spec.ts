// UL-245: thread replies are live. A committed reply → `thread:reply:new` with the root's summary;
// an edit or delete → `thread:reply:updated` / `thread:reply:deleted`. Sent after the commit to the
// channel's readers across two app instances (shared Postgres and Redis), like `message:new`
// (ADR-0006 and its amendment). A retry publishes nothing.
// Run with `pnpm test:integration`.
import { randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
  ThreadReplyNewEvent,
  ThreadReplyResponse,
} from '@app/contracts';
import { createChannel, deleteReply, patchReply, postMessage, postReply } from './support/http.js';
import { recordEvents } from './support/events.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

// Concurrent reply races send faster than a user may (the UL-417 send limit covers replies too).
const stand = useStand({ instances: ['test-api-1', 'test-api-2'], rateLimits: NO_RATE_LIMITS });
const { apps } = stand;

async function rootIn(channelId: string): Promise<MessageResponse> {
  const posted = await postMessage(apps[0]!, channelId, 'root');
  expect(posted.status).toBe(201);
  return MessageResponse.parse(await posted.json());
}

describe('thread:reply:new after commit, across instances', () => {
  it('announces a reply with the root summary to readers on both replicas', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await rootIn(channelId);

    const here = await stand.connect(apps[0]!, 'author-here');
    const there = await stand.connect(apps[1]!, 'reader-there');
    const hereEvents = recordEvents(here, THREAD_REPLY_NEW_EVENT, ThreadReplyNewEvent.parse);
    const thereEvents = recordEvents(there, THREAD_REPLY_NEW_EVENT, ThreadReplyNewEvent.parse);

    const response = await postReply(apps[0]!, channelId, root.id, 'first');
    expect(response.status).toBe(201);
    const reply = ThreadReplyResponse.parse(await response.json());

    await hereEvents.waitForCount(1);
    await thereEvents.waitForCount(1);
    for (const events of [hereEvents.events, thereEvents.events]) {
      expect(events).toHaveLength(1);
      expect(events[0]?.reply).toEqual(reply);
      expect(events[0]?.thread).toMatchObject({
        replyCount: 1,
        recentReplierIds: [reply.authorId],
      });
    }
  });

  it('publishes nothing for a retry of the same reply', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await rootIn(channelId);
    const clientMsgId = randomUUIDv7();
    const first = await postReply(apps[0]!, channelId, root.id, 'once', clientMsgId);
    expect(first.status).toBe(201);

    const reader = await stand.connect(apps[1]!, 'reader');
    const replyEvents = recordEvents(reader, THREAD_REPLY_NEW_EVENT, ThreadReplyNewEvent.parse);
    const retry = await postReply(apps[0]!, channelId, root.id, 'once', clientMsgId);
    expect(retry.status).toBe(201);

    // A control event on the same channel: a reply event for the retry would arrive before it.
    const control = recordEvents(reader, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
    await rootIn(channelId);
    await control.waitForCount(1);
    expect(replyEvents.events).toEqual([]);
  });

  it('counts concurrent replies: the greatest summary counts them all', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await rootIn(channelId);
    const reader = await stand.connect(apps[1]!, 'reader');
    const replyEvents = recordEvents(reader, THREAD_REPLY_NEW_EVENT, ThreadReplyNewEvent.parse);

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        postReply(apps[index % 2]!, channelId, root.id, `reply ${String(index)}`),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([201, 201, 201, 201, 201]);

    await replyEvents.waitForCount(5);
    const counts = replyEvents.events.map((event) => event.thread.replyCount);
    expect(Math.max(...counts)).toBe(5);
    expect(new Set(replyEvents.events.map((event) => event.reply.threadSeq))).toEqual(
      new Set([1, 2, 3, 4, 5]),
    );
  });
});

describe('thread:reply:updated and thread:reply:deleted after commit', () => {
  it('announces an edit and a delete of a reply with the full reply', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await rootIn(channelId);
    const posted = await postReply(apps[0]!, channelId, root.id, 'draft');
    expect(posted.status).toBe(201);
    const reply = ThreadReplyResponse.parse(await posted.json());

    const reader = await stand.connect(apps[1]!, 'reader');
    const updated = recordEvents(reader, THREAD_REPLY_UPDATED_EVENT, ThreadReplyChangedEvent.parse);
    const deleted = recordEvents(reader, THREAD_REPLY_DELETED_EVENT, ThreadReplyChangedEvent.parse);

    const edit = await patchReply(apps[0]!, channelId, root.id, reply.id, 'final', reply.version);
    expect(edit.status).toBe(200);
    const edited = ThreadReplyResponse.parse(await edit.json());
    await updated.waitForCount(1);
    expect(updated.events).toEqual([{ reply: edited }]);

    const removal = await deleteReply(apps[0]!, channelId, root.id, reply.id);
    expect(removal.status).toBe(200);
    const tombstone = ThreadReplyResponse.parse(await removal.json());
    await deleted.waitForCount(1);
    expect(deleted.events).toEqual([{ reply: tombstone }]);
    expect(tombstone.body).toBe('');
  });
});
