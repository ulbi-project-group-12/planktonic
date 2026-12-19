// UL-230: a read mark committed on one instance reaches every socket of the same user — on both
// instances — as `read:updated` in `user:{id}`, and nobody else's.
//
// "No event" is proven with a control event, as in message-new.int-spec.ts: the instance that
// would have emitted the unwanted event then emits a wanted one to the same socket. One
// instance's broadcasts stay in order, so once the wanted event has arrived the unwanted one can
// no longer come.
import { READ_UPDATED_EVENT, ReadUpdatedEvent } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { recordEvents } from './support/events.js';
import { authorization, createChannel, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

/** A channel the seeded author and `other` may both read, with `lastSeq` messages handed out. */
async function sharedChannel(lastSeq: bigint) {
  const channelId = await createChannel(stand.prisma);
  const channel = await stand.prisma.channel.update({
    where: { id: channelId },
    data: { lastSeq },
    select: { workspaceId: true, projectId: true },
  });
  const other = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'other',
      email: `other-${channelId}@users.invalid`,
      passwordHash: '!',
      workspaceMemberships: { create: { workspaceId: channel.workspaceId, role: WsRole.MEMBER } },
      projectMemberships: { create: { projectId: channel.projectId!, role: ProjectRole.MEMBER } },
    },
    select: { id: true },
  });
  return { channelId, other };
}

async function markRead(appIndex: number, userId: string, channelId: string, seq: string) {
  const app = apps[appIndex]!;
  const response = await fetch(`${await app.getUrl()}/api/channels/${channelId}/read`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ seq }),
  });
  expect(response.status).toBe(200);
}

describe('read:updated (UL-230)', () => {
  it("reaches the user's sockets on both instances, and only that user's", async () => {
    const { channelId, other } = await sharedChannel(60n);
    const [tabA, tabB, otherTab] = await Promise.all([
      stand.connect(apps[0]!, 'A'),
      stand.connect(apps[1]!, 'B'),
      stand.connect(apps[1]!, 'other', { as: other.id }),
    ]);
    const onA = recordEvents(tabA, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);
    const onB = recordEvents(tabB, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);
    const onOther = recordEvents(otherTab, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);

    // Tab A reads the channel through instance 1; tab B sits on instance 2.
    await markRead(0, DEFAULT_AUTHOR_ID, channelId, '50');
    await onA.waitForCount(1);
    await onB.waitForCount(1);
    expect(onA.events).toEqual([
      { channelId, lastReadSeq: '50', unreadCount: 10, mentionCount: 0 },
    ]);
    expect(onB.events).toEqual([
      { channelId, lastReadSeq: '50', unreadCount: 10, mentionCount: 0 },
    ]);

    // The control: the other user's own mark, from the same instance, comes after the author's.
    await markRead(0, other.id, channelId, '10');
    await onOther.waitForCount(1);
    expect(onOther.events).toEqual([
      { channelId, lastReadSeq: '10', unreadCount: 50, mentionCount: 0 },
    ]);
  });

  it('carries the exact foreign unread count, excluding messages the reader sent', async () => {
    const { channelId, other } = await sharedChannel(0n);
    const tab = await stand.connect(apps[0]!, 'A');
    const events = recordEvents(tab, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);
    const send = (body: string, userId = DEFAULT_AUTHOR_ID) =>
      postMessage(apps[0]!, channelId, body, undefined, userId);

    expect((await send('mine')).status).toBe(201); // seq 1, the author's pointer.
    expect((await send('foreign', other.id)).status).toBe(201); // seq 2, unread.
    expect((await send('mine again')).status).toBe(201); // seq 3, never unread to its author.

    await markRead(0, DEFAULT_AUTHOR_ID, channelId, '2');
    await events.waitForCount(1);
    expect(events.events).toEqual([
      { channelId, lastReadSeq: '2', unreadCount: 0, mentionCount: 0 },
    ]);
  });

  it('carries the stored pointer, not the requested one', async () => {
    const { channelId } = await sharedChannel(60n);
    const tab = await stand.connect(apps[1]!, 'B');
    const events = recordEvents(tab, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);

    await markRead(0, DEFAULT_AUTHOR_ID, channelId, '50');
    await markRead(0, DEFAULT_AUTHOR_ID, channelId, '40');
    await markRead(0, DEFAULT_AUTHOR_ID, channelId, '999');
    await events.waitForCount(3);
    expect(
      events.events.map(({ lastReadSeq, unreadCount }) => ({ lastReadSeq, unreadCount })),
    ).toEqual([
      { lastReadSeq: '50', unreadCount: 10 },
      { lastReadSeq: '50', unreadCount: 10 },
      { lastReadSeq: '60', unreadCount: 0 },
    ]);
  });
});
