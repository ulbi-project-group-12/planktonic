// UL-234: a message that mentions `<@userId>` commits a `mentions` row with it, and after the
// commit the mentioned person gets `mention:new` in `user:{id}`, across two app instances in one
// process (shared Postgres and Redis, Redis Streams adapter between them). Someone who cannot see
// the channel gets neither a row nor an event; the author gets no event for mentioning themselves.
// Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, as in message-new.int-spec.ts: the instance that would
// have emitted the unwanted event then emits a wanted one to the same socket. One instance's
// broadcasts stay in order, so once the control has arrived the unwanted event can no longer come.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { Socket } from 'socket.io-client';
import { describe, expect, it } from 'vitest';
import {
  formatUserMention,
  MENTION_NEW_EVENT,
  MentionNewEvent,
  MessageResponse,
} from '@app/contracts';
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
 * A public channel of project WEB in a fresh workspace: the seeded author and `reader` are in the
 * project and may read it, `outsider` is only in the workspace and may not.
 */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const reader = await user('reader');
  const outsider = await user('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'OWNER' },
          { userId: reader, role: 'MEMBER' },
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
              { userId: reader, role: 'MEMBER' },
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
      name: `general-${unique}`,
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
    select: { id: true },
  });
  return { channelId: channel.id, reader, outsider };
}

async function post(channelId: string, body: string): Promise<MessageResponse> {
  const response = await postMessage(apps[0]!, channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

function mentionsOf(messageId: string) {
  return stand.prisma.mention.findMany({
    where: { messageId },
    select: { userId: true, channelId: true, seq: true, kind: true },
    orderBy: { userId: 'asc' },
  });
}

/**
 * Proves `events` holds exactly `expected` and nothing else from instance 1 (where the send ran):
 * a control `mention:new` to the user's room arrives after anything that instance sent before.
 */
async function expectOnly(
  userId: string,
  events: EventRecorder<MentionNewEvent>,
  expected: MentionNewEvent[],
): Promise<void> {
  const control = MessageResponse.parse({
    id: randomUUIDv7(),
    seq: '1',
    channelId: randomUUID(),
    authorId: DEFAULT_AUTHOR_ID,
    clientMsgId: randomUUIDv7(),
    body: `control for ${userId}`,
    createdAt: new Date().toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  });
  apps[0]!
    .get(RealtimePublisher)
    .publish(userRoom(userId), MENTION_NEW_EVENT, { kind: 'user', message: control });
  await events.waitForCount(expected.length + 1);
  expect(events.events).toEqual([...expected, { kind: 'user', message: control }]);
}

function listen(client: Socket): EventRecorder<MentionNewEvent> {
  return recordEvents(client, MENTION_NEW_EVENT, MentionNewEvent.parse);
}

describe('mentions (UL-234)', () => {
  it('stores the mention with the message and tells the mentioned reader on the other instance', async () => {
    const { channelId, reader, outsider } = await team();
    const readerEvents = listen(await stand.connect(apps[1]!, 'reader', { as: reader }));
    const outsiderEvents = listen(await stand.connect(apps[1]!, 'outsider', { as: outsider }));
    const authorEvents = listen(await stand.connect(apps[1]!, 'author'));

    const message = await post(
      channelId,
      `${formatUserMention(reader)} ${formatUserMention(outsider)} ${formatUserMention(DEFAULT_AUTHOR_ID)} ` +
        `and again ${formatUserMention(reader).toUpperCase()}`,
    );

    // The row is committed with the message: only the reader, once, nobody who cannot see it.
    await expect(mentionsOf(message.id)).resolves.toEqual([
      { userId: reader, channelId, seq: BigInt(message.seq), kind: 'USER' },
    ]);
    await expectOnly(reader, readerEvents, [{ kind: 'user', message }]);
    await expectOnly(outsider, outsiderEvents, []);
    await expectOnly(DEFAULT_AUTHOR_ID, authorEvents, []);
  });

  it('mentions nobody for an unknown id or a lookalike, and a retry mentions nobody again', async () => {
    const { channelId, reader } = await team();
    const readerEvents = listen(await stand.connect(apps[1]!, 'reader', { as: reader }));
    const clientMsgId = randomUUIDv7();
    const body = `${formatUserMention(randomUUID())} <@reader> ${formatUserMention(reader)}`;

    const first = await postMessage(apps[0]!, channelId, body, clientMsgId);
    expect(first.status).toBe(201);
    const message = MessageResponse.parse(await first.json());
    const retry = await postMessage(apps[1]!, channelId, body, clientMsgId);
    expect(retry.status).toBe(201);

    await expect(mentionsOf(message.id)).resolves.toEqual([
      { userId: reader, channelId, seq: BigInt(message.seq), kind: 'USER' },
    ]);
    await expectOnly(reader, readerEvents, [{ kind: 'user', message }]);
  });
});
