// UL-234: a `<@userId>` in a sent message → a `mentions` row in the message's own transaction and,
// after the commit, `mention:new` in the mentioned user's `user:{id}` room, across two app
// instances in one process (shared Postgres and Redis, Redis Streams adapter between them).
// Someone who cannot read the channel gets neither, the send still succeeds, and the author never
// notifies themselves. UL-235: `<!here>` mentions every other reader of the channel; an edit
// re-syncs the rows and tells only the newly mentioned; a delete removes the rows in its own
// transaction. UL-841: a thread reply mentions people by the same rules, but its rows have no `seq`,
// send no `mention:new` and leave the channel's counters alone. Run with `pnpm test:integration`.
//
// "No event" is proven with a control event, not a timer (as in message-new.int-spec.ts): the
// instance that would have emitted the unwanted event then emits a wanted one to the same user
// room. One instance's broadcasts stay in order, so once the control has arrived, nothing sent
// before it can still come.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  HERE_MENTION,
  MENTION_NEW_EVENT,
  MentionNewEvent,
  MessageResponse,
  mentionToken,
  ThreadReplyResponse,
} from '@app/contracts';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway.js';
import { recordEvents, type EventRecorder } from './support/events.js';
import {
  deleteMessage,
  deleteReply,
  patchMessage,
  patchReply,
  postMessage,
  postReply,
} from './support/http.js';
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
 * A PUBLIC channel of a fresh workspace: the seeded author, `member` and `second` are in its
 * project (all read the channel), `outsider` is only in the workspace (cannot read it). A PRIVATE
 * one has the author (ADMIN) and `member` in `channel_members`; `second` is only in the project.
 */
async function team(type: 'PUBLIC' | 'PRIVATE' = 'PUBLIC') {
  const unique = randomUUID().slice(0, 8);
  const member = await user('member');
  const second = await user('second');
  const outsider = await user('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `team-${unique}`,
      slug: `team-${unique}`,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'OWNER' },
          { userId: member, role: 'MEMBER' },
          { userId: second, role: 'MEMBER' },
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
              { userId: second, role: 'MEMBER' },
            ],
          },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type,
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
      ...(type === 'PRIVATE' && {
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' },
            { userId: member, role: 'MEMBER' },
          ],
        },
      }),
    },
    select: { id: true },
  });
  return {
    channelId: channel.id,
    workspaceId: workspace.id,
    projectId: workspace.projects[0]!.id,
    member,
    second,
    outsider,
  };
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

describe('mentions: @here, edit and delete (UL-235)', () => {
  function eventOf(message: MessageResponse, kind: MentionNewEvent['kind']): MentionNewEvent {
    return {
      channelId: message.channelId,
      messageId: message.id,
      seq: message.seq,
      authorId: DEFAULT_AUTHOR_ID,
      kind,
    };
  }

  async function edit(channelId: string, message: MessageResponse, body: string) {
    const response = await patchMessage(apps[0]!, channelId, message.id, body, message.version);
    expect(response.status).toBe(200);
    return MessageResponse.parse(await response.json());
  }

  it('mentions every other reader for <!here>, someone also named once as USER', async () => {
    const { channelId, member, second, outsider } = await team();
    const named = await listen(apps[1]!, 'member on 2', member);
    const here = await listen(apps[1]!, 'second on 2', second);
    const outside = await listen(apps[1]!, 'outsider on 2', outsider);
    const self = await listen(apps[1]!, 'author on 2', DEFAULT_AUTHOR_ID);

    const message = await post(channelId, `${HERE_MENTION} ${mentionToken(member)} release at 5`);

    const seq = BigInt(message.seq);
    expect(await mentionsOf(message.id)).toEqual(
      [
        { userId: member, channelId, seq, kind: 'USER' },
        { userId: second, channelId, seq, kind: 'HERE' },
      ].sort((a, b) => a.userId.localeCompare(b.userId)),
    );
    await expectOnly(member, named.events, [eventOf(message, 'USER')]);
    await expectOnly(second, here.events, [eventOf(message, 'HERE')]);
    await expectOnly(outsider, outside.events, []);
    await expectOnly(DEFAULT_AUTHOR_ID, self.events, []);
  });

  it('re-syncs the rows on an edit and tells only the newly mentioned', async () => {
    const { channelId, member, second } = await team();
    const dropped = await listen(apps[1]!, 'member on 2', member);
    const added = await listen(apps[1]!, 'second on 2', second);
    const sent = await post(channelId, `hi ${mentionToken(member)}`);
    await dropped.events.waitForCount(1);

    const edited = await edit(channelId, sent, `hi ${mentionToken(second)}`);

    expect(await mentionsOf(sent.id)).toEqual([
      { userId: second, channelId, seq: BigInt(sent.seq), kind: 'USER' },
    ]);
    // The dropped reader got the send's event only; the new one gets one for the edit.
    await expectOnly(member, dropped.events, [eventOf(sent, 'USER')]);
    await expectOnly(second, added.events, [eventOf(edited, 'USER')]);
  });

  it('tells nobody again when an edit keeps a mention or only changes its kind', async () => {
    const { channelId, member, second } = await team();
    const named = await listen(apps[1]!, 'member on 2', member);
    const here = await listen(apps[1]!, 'second on 2', second);
    const sent = await post(channelId, `${HERE_MENTION} look`);
    await named.events.waitForCount(1);
    await here.events.waitForCount(1);

    await edit(channelId, sent, `${HERE_MENTION} look, ${mentionToken(member)}`);

    const seq = BigInt(sent.seq);
    expect(await mentionsOf(sent.id)).toEqual(
      [
        { userId: member, channelId, seq, kind: 'USER' },
        { userId: second, channelId, seq, kind: 'HERE' },
      ].sort((a, b) => a.userId.localeCompare(b.userId)),
    );
    await expectOnly(member, named.events, [eventOf(sent, 'HERE')]);
    await expectOnly(second, here.events, [eventOf(sent, 'HERE')]);
  });

  it('removes every row when an edit drops all mentions', async () => {
    const { channelId, member } = await team();
    const sent = await post(channelId, `${HERE_MENTION} ${mentionToken(member)}`);
    expect(await mentionsOf(sent.id)).toHaveLength(2);

    await edit(channelId, sent, 'never mind');

    expect(await mentionsOf(sent.id)).toEqual([]);
  });

  it('removes the mentions of a deleted message with it', async () => {
    const { channelId, member } = await team();
    const sent = await post(channelId, `${HERE_MENTION} ${mentionToken(member)}`);
    expect(await mentionsOf(sent.id)).toHaveLength(2);

    const response = await deleteMessage(apps[0]!, channelId, sent.id);
    expect(response.status).toBe(200);

    expect(await mentionsOf(sent.id)).toEqual([]);
  });

  it('pings nobody who became a reader after the send when an old <!here> is edited', async () => {
    const { channelId, workspaceId, projectId } = await team();
    const sent = await post(channelId, `${HERE_MENTION} look`);
    const before = await mentionsOf(sent.id);
    const late = await user('late');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId, userId: late, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({ data: { projectId, userId: late, role: 'MEMBER' } });
    const lateListener = await listen(apps[1]!, 'late on 2', late);

    await edit(channelId, sent, `${HERE_MENTION} look again`);

    expect(await mentionsOf(sent.id)).toEqual(before);
    await expectOnly(late, lateListener.events, []);
  });

  it('mentions only channel members for <!here> in a PRIVATE channel, no deactivated one', async () => {
    const { channelId, workspaceId, projectId, member, second, outsider } = await team('PRIVATE');
    const gone = await user('gone');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId, userId: gone, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({ data: { projectId, userId: gone, role: 'MEMBER' } });
    await stand.prisma.channelMember.create({ data: { channelId, userId: gone, role: 'MEMBER' } });
    await stand.prisma.user.update({ where: { id: gone }, data: { deactivatedAt: new Date() } });
    // The server drops the sockets of a deactivated user, at the check after the handshake or at a
    // later one (RealtimeGateway.confirm, RealtimeService.disconnectEndedSessions), so theirs may be
    // closed before the control event. Somebody else's socket in their room hears the same events.
    const goneRoom = await listen(apps[1]!, "in gone's room on 2", outsider);
    apps[1]!.get(RealtimeGateway).server.local.in(userRoom(outsider)).socketsJoin(userRoom(gone));
    const notInChannel = await listen(apps[1]!, 'second on 2', second);

    const message = await post(channelId, `${HERE_MENTION} private`);

    expect(await mentionsOf(message.id)).toEqual([
      { userId: member, channelId, seq: BigInt(message.seq), kind: 'HERE' },
    ]);
    await expectOnly(second, notInChannel.events, []);
    await expectOnly(gone, goneRoom.events, []);
  });
});

describe('mentions in thread replies (UL-841)', () => {
  async function reply(channelId: string, rootId: string, body: string, key?: string) {
    const response = await postReply(apps[0]!, channelId, rootId, body, key);
    expect(response.status).toBe(201);
    return ThreadReplyResponse.parse(await response.json());
  }

  /** The `mention.created` events of one message, as the worker would get them. */
  async function eventsOf(messageId: string) {
    const rows = await stand.prisma.outbox.findMany({
      where: { type: 'mention.created' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows
      .map(({ payload }) => payload as { messageId: string; recipients: { userId: string }[] })
      .filter((payload) => payload.messageId === messageId);
  }

  it('writes the row and the event with the reply and sends no mention:new', async () => {
    const { channelId, workspaceId, member } = await team();
    const listener = await listen(apps[1]!, 'member on 2', member);
    const root = await post(channelId, 'root');

    const sent = await reply(channelId, root.id, `${mentionToken(member)} look`);

    expect(await mentionsOf(sent.id)).toEqual([
      { userId: member, channelId, seq: null, kind: 'USER' },
    ]);
    expect(await eventsOf(sent.id)).toEqual([
      {
        messageId: sent.id,
        channelId,
        workspaceId,
        parentId: root.id,
        authorId: DEFAULT_AUTHOR_ID,
        recipients: [{ userId: member, kind: 'USER' }],
      },
    ]);
    await expectOnly(member, listener.events, []);
  });

  it('mentions only readers of a PRIVATE channel, by name and by <!here>', async () => {
    const { channelId, member, second, outsider } = await team('PRIVATE');
    const root = await post(channelId, 'root');

    const named = await reply(
      channelId,
      root.id,
      [member, second, outsider].map((id) => mentionToken(id)).join(' '),
    );
    const here = await reply(channelId, root.id, HERE_MENTION);

    expect((await mentionsOf(named.id)).map(({ userId }) => userId)).toEqual([member]);
    expect((await mentionsOf(here.id)).map(({ userId }) => userId)).toEqual([member]);
  });

  it('mentions nobody who was removed from the channel before the reply', async () => {
    const { channelId, member } = await team('PRIVATE');
    const root = await post(channelId, `${mentionToken(member)} root`);
    await stand.prisma.channelMember.deleteMany({ where: { channelId, userId: member } });

    const sent = await reply(channelId, root.id, `${mentionToken(member)} still here?`);

    expect(await mentionsOf(sent.id)).toEqual([]);
    expect(await eventsOf(sent.id)).toEqual([]);
  });

  it('writes one row and one event for a reply sent twice, one after the other and at once', async () => {
    const { channelId, member } = await team();
    const root = await post(channelId, 'root');
    const key = randomUUIDv7();
    const body = mentionToken(member);

    const sent = await reply(channelId, root.id, body, key);
    expect((await reply(channelId, root.id, body, key)).id).toBe(sent.id);
    const raceKey = randomUUIDv7();
    const [one, two] = await Promise.all([
      reply(channelId, root.id, body, raceKey),
      reply(channelId, root.id, body, raceKey),
    ]);

    expect(two.id).toBe(one.id);
    for (const { id } of [sent, one]) {
      expect(await mentionsOf(id)).toHaveLength(1);
      expect(await eventsOf(id)).toHaveLength(1);
    }
  });

  it('re-syncs the rows on an edit, tells only the new, and drops them with a delete', async () => {
    const { channelId, member, second } = await team();
    const root = await post(channelId, 'root');
    const sent = await reply(channelId, root.id, `${mentionToken(member)} look`);

    const edited = await patchReply(
      apps[0]!,
      channelId,
      root.id,
      sent.id,
      `${mentionToken(second)} look`,
      sent.version,
    );
    expect(edited.status).toBe(200);

    expect(await mentionsOf(sent.id)).toEqual([
      { userId: second, channelId, seq: null, kind: 'USER' },
    ]);
    expect((await eventsOf(sent.id)).map(({ recipients }) => recipients)).toEqual([
      [{ userId: member, kind: 'USER' }],
      [{ userId: second, kind: 'USER' }],
    ]);

    expect((await deleteReply(apps[0]!, channelId, root.id, sent.id)).status).toBe(200);
    expect(await mentionsOf(sent.id)).toEqual([]);
  });
});
