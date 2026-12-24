// Unread counts (UL-229): the monotonic read mark, the counts in the sidebar lists, and a sender's
// own message never being unread to them.
import { randomUUIDv7 } from 'node:crypto';
import {
  ListChannelsResponseSchema,
  ListDirectMessagesResponseSchema,
  ListGroupConversationsResponseSchema,
  MarkChannelReadResponseSchema,
  MessageResponse,
  ScheduledMessageResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import {
  ChannelRole,
  ChannelType,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ReadStateRepository } from '../../src/modules/read-state/read-state.repository.js';
import { authorization } from './support/http.js';
import { raceUnderChannelLock, waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
}

/**
 * Workspace "team" (owner: the seeded author) with project WEB, whose members are the author and
 * `member`. `wsMember` is in the workspace only, `outsider` in nothing.
 */
async function setup() {
  const member = await createUser('member');
  const wsMember = await createUser('ws-member');
  const outsider = await createUser('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: wsMember.id, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: ProjectRole.MEMBER },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  return { workspace, project, member, wsMember, outsider };
}

/** A PUBLIC channel of the project whose last handed-out `seq` is `lastSeq`. */
async function createChannel(
  scope: { workspace: { id: string }; project: { id: string } },
  name: string,
  lastSeq = 0n,
) {
  return stand.prisma.channel.create({
    data: {
      workspaceId: scope.workspace.id,
      projectId: scope.project.id,
      type: ChannelType.PUBLIC,
      name,
      lastSeq,
      createdById: DEFAULT_AUTHOR_ID,
    },
    select: { id: true },
  });
}

async function api(
  userId: string,
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<Response> {
  const app = stand.apps[0]!;
  const method = init.method ?? ('body' in init ? 'POST' : 'GET');
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function markRead(userId: string, channelId: string, seq: string) {
  const response = await api(userId, `/channels/${channelId}/read`, { body: { seq } });
  expect(response.status).toBe(200);
  return MarkChannelReadResponseSchema.parse(await response.json());
}

async function send(userId: string, channelId: string, body = 'hello') {
  const response = await api(userId, `/channels/${channelId}/messages`, {
    body: { clientMsgId: randomUUIDv7(), body },
  });
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function forward(
  userId: string,
  sourceChannelId: string,
  messageId: string,
  targetChannelId: string,
) {
  const response = await api(userId, `/channels/${sourceChannelId}/messages/${messageId}/forward`, {
    body: { targetChannelId, clientMsgId: randomUUIDv7() },
  });
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function sendScheduledNow(userId: string, channelId: string) {
  const scheduledResponse = await api(userId, `/channels/${channelId}/scheduled-messages`, {
    body: {
      clientMsgId: randomUUIDv7(),
      body: 'scheduled',
      sendAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    },
  });
  expect(scheduledResponse.status).toBe(201);
  const scheduled = ScheduledMessageResponse.parse(await scheduledResponse.json());
  const sent = await api(userId, `/scheduled-messages/${scheduled.id}/send`, { method: 'POST' });
  expect(sent.status).toBe(201);
  return MessageResponse.parse(await sent.json());
}

async function listChannels(userId: string) {
  const response = await api(userId, '/workspaces/team/projects/WEB/channels');
  expect(response.status).toBe(200);
  return ListChannelsResponseSchema.parse(await response.json());
}

async function storedPointer(userId: string, channelId: string) {
  const row = await stand.prisma.channelReadState.findUnique({
    where: { userId_channelId: { userId, channelId } },
    select: { lastReadSeq: true },
  });
  return row?.lastReadSeq;
}

describe('POST /channels/:channelId/read (UL-229)', () => {
  it('is monotonic: 50 then 40 leaves 50', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 60n);

    expect(await markRead(scope.member.id, channel.id, '50')).toEqual({
      channelId: channel.id,
      lastReadSeq: '50',
      unreadCount: 10,
      mentionCount: 0,
    });
    expect(await markRead(scope.member.id, channel.id, '40')).toEqual({
      channelId: channel.id,
      lastReadSeq: '50',
      unreadCount: 10,
      mentionCount: 0,
    });
    expect(await storedPointer(scope.member.id, channel.id)).toBe(50n);
  });

  it('is monotonic: 40 then 50 leaves 50', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 60n);

    await markRead(scope.member.id, channel.id, '40');
    expect((await markRead(scope.member.id, channel.id, '50')).lastReadSeq).toBe('50');
    expect(await storedPointer(scope.member.id, channel.id)).toBe(50n);
  });

  it('leaves the highest seq when 50 and 40 race', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 60n);

    await Promise.all([
      markRead(scope.member.id, channel.id, '50'),
      markRead(scope.member.id, channel.id, '40'),
    ]);
    expect(await storedPointer(scope.member.id, channel.id)).toBe(50n);
  });

  it('moves lastReadAt only when the pointer moves', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 60n);
    await markRead(scope.member.id, channel.id, '50');
    const key = { userId_channelId: { userId: scope.member.id, channelId: channel.id } };
    const first = await stand.prisma.channelReadState.findUniqueOrThrow({ where: key });

    await markRead(scope.member.id, channel.id, '40');
    const unchanged = await stand.prisma.channelReadState.findUniqueOrThrow({ where: key });
    expect(unchanged.lastReadAt).toEqual(first.lastReadAt);

    await markRead(scope.member.id, channel.id, '55');
    const moved = await stand.prisma.channelReadState.findUniqueOrThrow({ where: key });
    expect(moved.lastReadAt.getTime()).toBeGreaterThanOrEqual(first.lastReadAt.getTime());
    expect(moved.lastReadSeq).toBe(55n);
  });

  it('clamps a seq past the last message to the last message', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 7n);

    expect(await markRead(scope.member.id, channel.id, '9007199254740993')).toEqual({
      channelId: channel.id,
      lastReadSeq: '7',
      unreadCount: 0,
      mentionCount: 0,
    });
    // A message sent after the over-eager mark is still unread.
    await send(DEFAULT_AUTHOR_ID, channel.id);
    const [listed] = await listChannels(scope.member.id);
    expect(listed).toMatchObject({ lastReadSeq: '7', unreadCount: 1 });
  });

  it('clamps a seq past the bigint range instead of failing', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 7n);

    expect(await markRead(scope.member.id, channel.id, '99999999999999999999')).toEqual({
      channelId: channel.id,
      lastReadSeq: '7',
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it('answers 404 to anyone who cannot read the channel, and stores nothing', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 5n);

    for (const user of [scope.wsMember, scope.outsider]) {
      const response = await api(user.id, `/channels/${channel.id}/read`, { body: { seq: '1' } });
      expect(response.status).toBe(404);
      expect(await storedPointer(user.id, channel.id)).toBeUndefined();
    }
    const missing = await api(scope.member.id, `/channels/${randomUUIDv7()}/read`, {
      body: { seq: '1' },
    });
    expect(missing.status).toBe(404);
  });

  it.each([{ seq: '0' }, { seq: 5 }, { seq: '-1' }, {}])('rejects the body %j', async (body) => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general', 5n);
    const response = await api(scope.member.id, `/channels/${channel.id}/read`, { body });
    expect(response.status).toBe(400);
    expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
  });

  it('marks an archived channel read: reading it is allowed', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'old', 3n);
    await stand.prisma.channel.update({
      where: { id: channel.id },
      data: { archivedAt: new Date() },
    });
    expect((await markRead(scope.member.id, channel.id, '3')).unreadCount).toBe(0);
  });
});

describe("a sender's own messages (UL-787)", () => {
  it('keeps a foreign unread message before own sends, and a mark counts only what is foreign', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');

    await send(scope.member.id, channel.id, 'mine'); // seq 1: the pointer starts here.
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign'); // seq 2, unread to member.
    await send(scope.member.id, channel.id, 'after foreign'); // seq 3.

    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '1',
      unreadCount: 1,
    });

    await send(scope.member.id, channel.id, 'still after foreign'); // seq 4.
    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });

    // Reading the foreign seq 2 leaves own seqs 3 and 4 above the pointer, and they are not unread.
    expect(await markRead(scope.member.id, channel.id, '2')).toMatchObject({
      lastReadSeq: '2',
      unreadCount: 0,
    });
    await send(scope.member.id, channel.id, 'caught up'); // seq 5: nothing foreign is between.
    expect(await storedPointer(scope.member.id, channel.id)).toBe(5n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 0 });
  });

  it("moves over a run made only of the sender's own messages", async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');

    await send(scope.member.id, channel.id, 'one');
    await send(scope.member.id, channel.id, 'two');
    await send(scope.member.id, channel.id, 'three');

    expect(await storedPointer(scope.member.id, channel.id)).toBe(3n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '3',
      unreadCount: 0,
    });
  });

  it('a first own send in a channel with history still starts at that message', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'old one');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'old two');

    await send(scope.member.id, channel.id, 'my first');

    expect(await storedPointer(scope.member.id, channel.id)).toBe(3n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '3',
      unreadCount: 0,
    });
  });

  it('treats a forwarded copy as an own send without skipping the foreign unread before it', async () => {
    const scope = await setup();
    const source = await createChannel(scope, 'source');
    const target = await createChannel(scope, 'target');
    await send(scope.member.id, target.id, 'mine');
    await send(DEFAULT_AUTHOR_ID, target.id, 'foreign');
    const original = await send(DEFAULT_AUTHOR_ID, source.id, 'worth forwarding');

    await forward(scope.member.id, source.id, original.id, target.id);

    expect(await storedPointer(scope.member.id, target.id)).toBe(1n);
    const listed = await listChannels(scope.member.id);
    expect(listed.find((channel) => channel.id === target.id)).toMatchObject({ unreadCount: 1 });
  });

  it('treats a scheduled message as an own send without skipping the foreign unread before it', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');

    await sendScheduledNow(scope.member.id, channel.id);

    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });
  });

  it('a thread reply leaves the channel pointer and the foreign unread count alone', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    const root = await send(scope.member.id, channel.id, 'root');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');

    const reply = await api(
      scope.member.id,
      `/channels/${channel.id}/messages/${root.id}/replies`,
      {
        body: { clientMsgId: randomUUIDv7(), body: 'reply' },
      },
    );
    expect(reply.status).toBe(201);

    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '1',
      unreadCount: 1,
    });
  });

  it('a deleted foreign message still holds its unread seq position', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');
    const foreign = await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');
    const deleted = await api(DEFAULT_AUTHOR_ID, `/channels/${channel.id}/messages/${foreign.id}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);

    await send(scope.member.id, channel.id, 'after the tombstone');

    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });
  });

  it(
    'a send and the first read mark of its author at once: both succeed, no deadlock (UL-895)',
    async () => {
      const scope = await setup();
      const channel = await createChannel(scope, 'general');
      await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign'); // seq 1, and no read state of member.
      const app = stand.apps[0]!;
      const headers = {
        'content-type': 'application/json',
        authorization: await authorization(app, scope.member.id),
      };
      const url = `${await app.getUrl()}/api/channels/${channel.id}`;
      const post = (path: string, body: unknown) =>
        fetch(`${url}/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      const clientMsgId = randomUUIDv7();

      const { write, other } = await raceUnderChannelLock(
        stand.prisma,
        scope.member.id,
        () => post('messages', { clientMsgId, body: 'mine' }),
        () => post('read', { seq: '1' }),
      );

      expect({ send: write.status, read: other.status }).toEqual({ send: 201, read: 200 });
      expect(MessageResponse.parse(await write.json())).toMatchObject({ seq: '2', clientMsgId });
      expect(await stand.prisma.message.count({ where: { channelId: channel.id } })).toBe(2);
      expect(await storedPointer(scope.member.id, channel.id)).toBe(2n);
      expect((await listChannels(scope.member.id))[0]).toMatchObject({
        lastReadSeq: '2',
        unreadCount: 0,
      });
    },
    caseTimeout(2),
  );

  it.each([
    { mark: 1n, pointer: 1n, unreadCount: 2, mentionCount: 1 },
    { mark: 3n, pointer: 4n, unreadCount: 0, mentionCount: 0 },
  ])(
    'a first mark of $mark out of 3 that commits while a send waits for it leaves $pointer (UL-895)',
    async ({ mark, pointer, unreadCount, mentionCount }) => {
      const scope = await setup();
      const channel = await createChannel(scope, 'general');
      await send(DEFAULT_AUTHOR_ID, channel.id, 'one');
      await send(DEFAULT_AUTHOR_ID, channel.id, 'two');
      await send(DEFAULT_AUTHOR_ID, channel.id, `<@${scope.member.id}> three`);
      const app = stand.apps[0]!;
      const url = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
      // Made beforehand: a new session locks the user row that the mark below references.
      const headers = {
        'content-type': 'application/json',
        authorization: await authorization(app, scope.member.id),
      };

      let sending: Promise<Response> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            // The real mark, not committed yet: the send cannot see its row, only wait for it.
            const marks = new ReadStateRepository(tx as unknown as PrismaService);
            expect(await marks.markRead(scope.member.id, channel.id, mark)).toMatchObject({
              lastReadSeq: mark,
              mentionCount: BigInt(mentionCount),
            });
            sending = fetch(url, {
              method: 'POST',
              headers,
              body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'mine' }),
            });
            await waitFor(async () => {
              expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
            });
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );

        expect((await sending!).status).toBe(201);
      } finally {
        await sending?.catch(() => {});
      }
      expect(await storedPointer(scope.member.id, channel.id)).toBe(pointer);
      expect((await listChannels(scope.member.id))[0]).toMatchObject({
        lastReadSeq: String(pointer),
        unreadCount,
        mentionCount,
      });
    },
    caseTimeout(1),
  );

  it('parallel own sends with nothing foreign between end at the newest own seq', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');

    await Promise.all([
      send(scope.member.id, channel.id, 'parallel one'),
      send(scope.member.id, channel.id, 'parallel two'),
    ]);

    expect(await storedPointer(scope.member.id, channel.id)).toBe(2n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '2',
      unreadCount: 0,
    });
  });

  it('parallel own sends behind a foreign unread message neither move the pointer nor hide it', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');

    await Promise.all([
      send(scope.member.id, channel.id, 'parallel one'),
      send(scope.member.id, channel.id, 'parallel two'),
    ]);

    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });
  });

  it('a send racing a foreign message never loses that foreign message', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');

    await Promise.all([
      send(scope.member.id, channel.id, 'racing mine'),
      send(DEFAULT_AUTHOR_ID, channel.id, 'racing foreign'),
    ]);

    // Either order is possible. If the foreign one got seq 2 the pointer stays at 1; if the own
    // one got it first the pointer may be 2. In both cases exactly the foreign message is unread.
    expect([1n, 2n]).toContain(await storedPointer(scope.member.id, channel.id));
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });
  });

  it('a send racing a mark that reads the foreign message ends with nothing unread', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');

    await Promise.all([
      send(scope.member.id, channel.id, 'racing mine'),
      markRead(scope.member.id, channel.id, '2'),
    ]);

    // The mark may win first (the send then moves to 3) or after the send's decision (it stays at
    // 2). It never moves back, and the only foreign message was explicitly read either way.
    expect([2n, 3n]).toContain(await storedPointer(scope.member.id, channel.id));
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 0 });
  });
});

describe('unread counts in the lists (UL-229)', () => {
  it('sends each project channel with its foreign unread positions, all unread without a mark', async () => {
    const scope = await setup();
    const read = await createChannel(scope, 'a-read', 10n);
    const never = await createChannel(scope, 'b-never', 4n);
    const empty = await createChannel(scope, 'c-empty');
    await markRead(scope.member.id, read.id, '6');

    expect(
      (await listChannels(scope.member.id)).map(({ id, lastReadSeq, unreadCount }) => ({
        id,
        lastReadSeq,
        unreadCount,
      })),
    ).toEqual([
      { id: read.id, lastReadSeq: '6', unreadCount: 4 },
      { id: never.id, lastReadSeq: '0', unreadCount: 4 },
      { id: empty.id, lastReadSeq: '0', unreadCount: 0 },
    ]);
    // Another reader's pointer is theirs alone.
    expect((await listChannels(DEFAULT_AUTHOR_ID))[0]).toMatchObject({ unreadCount: 10 });
  });

  it("does not count the sender's own message, and counts it for everyone else", async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');

    await send(scope.member.id, channel.id, 'one');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'two');

    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      lastReadSeq: '1',
      unreadCount: 1,
    });
    expect((await listChannels(DEFAULT_AUTHOR_ID))[0]).toMatchObject({
      lastReadSeq: '2',
      unreadCount: 0,
    });

    // Opening the channel reads it: the next list load shows nothing unread.
    await markRead(scope.member.id, channel.id, '2');
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 0 });
  });

  it('a retried send creates nothing and does not touch the pointer again', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(scope.member.id, channel.id, 'mine');
    await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');
    const clientMsgId = randomUUIDv7();
    const responses: MessageResponse[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await api(scope.member.id, `/channels/${channel.id}/messages`, {
        body: { clientMsgId, body: 'once' },
      });
      expect(response.status).toBe(201);
      responses.push(MessageResponse.parse(await response.json()));
    }

    expect(responses[1]).toMatchObject({ id: responses[0]!.id, seq: '3' });
    expect(await stand.prisma.message.count({ where: { channelId: channel.id } })).toBe(3);
    expect(await storedPointer(scope.member.id, channel.id)).toBe(1n);
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ unreadCount: 1 });
  });

  it('sends DMs and groups with their unread counts', async () => {
    const scope = await setup();
    const dm = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.DM,
        dmKey: `${scope.workspace.id}:dm`,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });
    const group = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.GROUP,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
            { userId: scope.wsMember.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });
    await send(DEFAULT_AUTHOR_ID, dm.id);
    await send(DEFAULT_AUTHOR_ID, dm.id);
    await send(DEFAULT_AUTHOR_ID, group.id);
    await markRead(scope.member.id, dm.id, '1');

    const dms = await api(scope.member.id, '/workspaces/team/direct-messages');
    expect(ListDirectMessagesResponseSchema.parse(await dms.json())).toEqual([
      expect.objectContaining({ channelId: dm.id, lastReadSeq: '1', unreadCount: 1 }),
    ]);
    const groups = await api(scope.member.id, '/workspaces/team/group-conversations');
    expect(ListGroupConversationsResponseSchema.parse(await groups.json())).toEqual([
      expect.objectContaining({ channelId: group.id, lastReadSeq: '0', unreadCount: 1 }),
    ]);
    const authorDms = await api(DEFAULT_AUTHOR_ID, '/workspaces/team/direct-messages');
    expect(ListDirectMessagesResponseSchema.parse(await authorDms.json())).toEqual([
      expect.objectContaining({ channelId: dm.id, lastReadSeq: '2', unreadCount: 0 }),
    ]);
  });

  it("DM and group counts exclude the caller's own messages above the pointer", async () => {
    const scope = await setup();
    const dm = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.DM,
        dmKey: `${scope.workspace.id}:dm-own`,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });
    const group = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.GROUP,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
            { userId: scope.wsMember.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });

    for (const channel of [dm, group]) {
      await send(scope.member.id, channel.id, 'mine');
      await send(DEFAULT_AUTHOR_ID, channel.id, 'foreign');
      await send(scope.member.id, channel.id, 'mine again');
    }

    const dms = await api(scope.member.id, '/workspaces/team/direct-messages');
    expect(ListDirectMessagesResponseSchema.parse(await dms.json())).toEqual([
      expect.objectContaining({ channelId: dm.id, lastReadSeq: '1', unreadCount: 1 }),
    ]);
    const groups = await api(scope.member.id, '/workspaces/team/group-conversations');
    expect(ListGroupConversationsResponseSchema.parse(await groups.json())).toEqual([
      expect.objectContaining({ channelId: group.id, lastReadSeq: '1', unreadCount: 1 }),
    ]);
  });
});

describe('unread mentions in the lists (UL-236)', () => {
  it('counts the mentions above the pointer, and a mark leaves only the ones above it', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    await send(DEFAULT_AUTHOR_ID, channel.id, `hi <@${scope.member.id}>`);
    await send(DEFAULT_AUTHOR_ID, channel.id, 'no mention here');
    await send(DEFAULT_AUTHOR_ID, channel.id, `again <@${scope.member.id}>`);

    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      unreadCount: 3,
      mentionCount: 2,
    });
    // Nobody mentioned the author: their own messages are read and count no mentions.
    expect((await listChannels(DEFAULT_AUTHOR_ID))[0]).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });

    expect(await markRead(scope.member.id, channel.id, '1')).toMatchObject({
      lastReadSeq: '1',
      unreadCount: 2,
      mentionCount: 1,
    });
    expect((await listChannels(scope.member.id))[0]).toMatchObject({ mentionCount: 1 });

    expect(await markRead(scope.member.id, channel.id, '3')).toMatchObject({ mentionCount: 0 });
    expect((await listChannels(scope.member.id))[0]).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it('leaves the counters alone for a mention in a thread reply (UL-841)', async () => {
    const scope = await setup();
    const channel = await createChannel(scope, 'general');
    const root = await send(DEFAULT_AUTHOR_ID, channel.id, `<@${scope.member.id}> root`);
    const reply = await api(
      DEFAULT_AUTHOR_ID,
      `/channels/${channel.id}/messages/${root.id}/replies`,
      { body: { clientMsgId: randomUUIDv7(), body: `<@${scope.member.id}> reply` } },
    );
    expect(reply.status).toBe(201);
    expect(await stand.prisma.mention.count({ where: { userId: scope.member.id } })).toBe(2);

    const [listed] = await listChannels(scope.member.id);
    expect(listed).toMatchObject({ unreadCount: 1, mentionCount: 1 });
    expect(await markRead(scope.member.id, channel.id, root.seq)).toMatchObject({
      unreadCount: 0,
      mentionCount: 0,
    });
  });

  it('counts each channel apart, in one list', async () => {
    const scope = await setup();
    const general = await createChannel(scope, 'general');
    const random = await createChannel(scope, 'random');
    await send(DEFAULT_AUTHOR_ID, random.id, `<@${scope.member.id}> look`);
    await send(DEFAULT_AUTHOR_ID, general.id, 'nothing for you');

    const listed = await listChannels(scope.member.id);
    expect(listed.map(({ id, mentionCount }) => ({ id, mentionCount }))).toEqual([
      { id: general.id, mentionCount: 0 },
      { id: random.id, mentionCount: 1 },
    ]);
  });

  it('sends DMs and groups with their unread mentions', async () => {
    const scope = await setup();
    const dm = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.DM,
        dmKey: `${scope.workspace.id}:dm-mentions`,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });
    const group = await stand.prisma.channel.create({
      data: {
        workspaceId: scope.workspace.id,
        type: ChannelType.GROUP,
        createdById: DEFAULT_AUTHOR_ID,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
            { userId: scope.member.id, role: ChannelRole.MEMBER },
            { userId: scope.wsMember.id, role: ChannelRole.MEMBER },
          ],
        },
      },
      select: { id: true },
    });
    await send(DEFAULT_AUTHOR_ID, dm.id, 'plain');
    await send(DEFAULT_AUTHOR_ID, group.id, `<@${scope.member.id}> and <@${scope.wsMember.id}>`);
    await send(DEFAULT_AUTHOR_ID, group.id, `<@${scope.member.id}> once more`);

    const dms = await api(scope.member.id, '/workspaces/team/direct-messages');
    expect(ListDirectMessagesResponseSchema.parse(await dms.json())).toEqual([
      expect.objectContaining({ channelId: dm.id, unreadCount: 1, mentionCount: 0 }),
    ]);
    const groups = await api(scope.member.id, '/workspaces/team/group-conversations');
    expect(ListGroupConversationsResponseSchema.parse(await groups.json())).toEqual([
      expect.objectContaining({ channelId: group.id, unreadCount: 2, mentionCount: 2 }),
    ]);
    const other = await api(scope.wsMember.id, '/workspaces/team/group-conversations');
    expect(ListGroupConversationsResponseSchema.parse(await other.json())).toEqual([
      expect.objectContaining({ channelId: group.id, mentionCount: 1 }),
    ]);

    await markRead(scope.member.id, group.id, '2');
    const after = await api(scope.member.id, '/workspaces/team/group-conversations');
    expect(ListGroupConversationsResponseSchema.parse(await after.json())).toEqual([
      expect.objectContaining({ channelId: group.id, unreadCount: 0, mentionCount: 0 }),
    ]);
  });
});
