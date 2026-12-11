// UL-234: a `<@userId>` in a sent message → a `mentions` row in the message's own transaction and,
// after the commit, `mention:new` in the mentioned user's `user:{id}` room, across two app
// instances in one process (shared Postgres and Redis, Redis Streams adapter between them).
// Someone who cannot read the channel gets neither, the send still succeeds, and the author never
// notifies themselves. Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, not a timer (as in message-new.int-spec.ts): the
// instance that would have emitted the unwanted event then emits a wanted one to the same user
// room. One instance's broadcasts stay in order, so once the control has arrived, nothing sent
// before it can still come.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { MENTION_NEW_EVENT, MentionNewEvent, MessageResponse, mentionToken } from '@app/contracts';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { recordEvents, type EventRecorder } from './support/events.js';
import { postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

async function user(name: string): Promise<string> {
  const created = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * A PUBLIC channel of a fresh workspace: the seeded author and `member` are in its project (both
 * read the channel), `outsider` is only in the workspace (cannot read it).
 */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const member = await user('member');
  const outsider = await user('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'OWNER' },
          { userId: member, role: 'MEMBER' },
          { userId: outsider, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: {
            create: [
              { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
              { userId: member, role: 'MEMBER' },
            ],
          },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
    select: { id: true },
  });
  return { channelId: channel.id, member, outsider };
}

async function post(channelId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(apps[0]!, channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function listen(app: INestApplication, label: string, as: string) {
  const client = await stand.connect(app, label, { as });
  return { client, events: recordEvents(client, MENTION_NEW_EVENT, MentionNewEvent.parse) };
}

/**
 * Proves `client` got no `mention:new` beyond `expected`: a control event from instance 1, the
 * one that handled the send, to the client's own user room arrives after anything it sent before.
 */
async function expectOnly(
  userId: string,
  events: EventRecorder<MentionNewEvent>,
  expected: MentionNewEvent[],
): Promise<void> {
  const control: MentionNewEvent = {
    channelId: randomUUID(),
    messageId: randomUUIDv7(),
    seq: '1',
    authorId: DEFAULT_AUTHOR_ID,
    kind: 'USER',
  };
  apps[0]!.get(RealtimePublisher).publish(userRoom(userId), MENTION_NEW_EVENT, control);
  await events.waitForCount(expected.length + 1);
  expect(events.events).toEqual([...expected, control]);
}

function mentionsOf(messageId: string) {
  return stand.prisma.mention.findMany({
    where: { messageId },
    select: { userId: true, channelId: true, seq: true, kind: true },
    orderBy: { userId: 'asc' },
  });
}

describe('mentions (UL-234)', () => {
  it('writes the row and sends mention:new to the mentioned reader on the other instance', async () => {
    const { channelId, member } = await team();
    const listener = await listen(apps[1]!, 'member on 2', member);

    const message = await post(channelId, `ping ${mentionToken(member)}, see this`);

    expect(await mentionsOf(message.id)).toEqual([
      { userId: member, channelId, seq: BigInt(message.seq), kind: 'USER' },
    ]);
    const expected: MentionNewEvent = {
      channelId,
      messageId: message.id,
      seq: message.seq,
      authorId: DEFAULT_AUTHOR_ID,
      kind: 'USER',
    };
    await listener.events.waitForCount(1);
    expect(listener.events.events).toEqual([expected]);
    await expectOnly(member, listener.events, [expected]);
  });

  it('skips someone who cannot read the channel: no row, no event, the send succeeds', async () => {
    const { channelId, member, outsider } = await team();
    const outside = await listen(apps[1]!, 'outsider on 2', outsider);

    const message = await post(channelId, `${mentionToken(outsider)} ${mentionToken(member)}`);

    expect((await mentionsOf(message.id)).map(({ userId }) => userId)).toEqual([member]);
    await expectOnly(outsider, outside.events, []);
  });

  it('does not mention the author, an unknown id or the same person twice', async () => {
    const { channelId, member } = await team();
    const self = await listen(apps[1]!, 'author on 2', DEFAULT_AUTHOR_ID);
    const body = [
      mentionToken(DEFAULT_AUTHOR_ID),
      mentionToken(randomUUID()),
      mentionToken(member),
      `<@${member.toUpperCase()}>`,
    ].join(' ');

    const message = await post(channelId, body);

    expect((await mentionsOf(message.id)).map(({ userId }) => userId)).toEqual([member]);
    await expectOnly(DEFAULT_AUTHOR_ID, self.events, []);
  });

  it('writes no second row and sends no second event for a retried send', async () => {
    const { channelId, member } = await team();
    const listener = await listen(apps[1]!, 'member on 2', member);
    const key = randomUUIDv7();
    const body = mentionToken(member);

    const first = await postMessage(apps[0]!, channelId, body, key);
    expect(first.status).toBe(201);
    const message = MessageResponse.parse(await first.json());
    await listener.events.waitForCount(1);
    const retry = await postMessage(apps[0]!, channelId, body, key);
    expect(retry.status).toBe(201);

    expect(await mentionsOf(message.id)).toHaveLength(1);
    await expectOnly(member, listener.events, [listener.events.events[0]!]);
  });
});
