// Thread replies against a real, migrated Postgres (UL-242). Run with `pnpm test:integration`.
//
// The key property mirrors the channel's: concurrent replies to one root get threadSeq 1..N with no
// gaps and no duplicates, and replyCount ends at N, because the UPDATE ... RETURNING on the root row
// serializes them. Replies take no channel seq: the feed and channels.last_seq never see them.
import { randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GetMessagesResponse,
  GetThreadResponse,
  HttpErrorResponse,
  MessageResponse,
  ThreadReplyResponse,
} from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  createChannel,
  deleteMessage,
  deleteReply,
  getMessages,
  getThread,
  patchMessage,
  patchReply,
  postMessage,
  postReply,
} from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const PARALLEL_REPLIES = 20;

// Parallel reply races send faster than a user may (the UL-417 send limit covers replies too).
const stand = useStand({ instances: ['test-api-1'], realtime: false, rateLimits: NO_RATE_LIMITS });
const app = () => stand.apps[0]!;

async function root(channelId: string, body = 'root'): Promise<MessageResponse> {
  const response = await postMessage(app(), channelId, body);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function reply(
  channelId: string,
  rootId: string,
  body: string,
  clientMsgId?: string,
  userId?: string,
): Promise<ThreadReplyResponse> {
  const response = await postReply(app(), channelId, rootId, body, clientMsgId, userId);
  expect(response.status).toBe(201);
  return ThreadReplyResponse.parse(await response.json());
}

async function thread(channelId: string, rootId: string, query: Record<string, string> = {}) {
  const response = await getThread(app(), channelId, rootId, query);
  expect(response.status).toBe(200);
  return GetThreadResponse.parse(await response.json());
}

async function lastSeq(channelId: string): Promise<bigint> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  return channel.lastSeq;
}

/** A user in the channel's workspace and project (can read and send), or an outsider. */
async function createUser(channelId: string, member: boolean): Promise<string> {
  const userId = randomUUIDv7();
  await stand.prisma.user.create({
    data: {
      id: userId,
      name: `it-user-${userId}`,
      email: `it-${userId}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
  });
  if (member) {
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.create({
      data: { userId, workspaceId: channel.workspaceId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { userId, projectId: channel.projectId!, role: 'MEMBER' },
    });
  }
  return userId;
}

async function errorCode(response: Response): Promise<string> {
  return HttpErrorResponse.parse(await response.json()).code;
}

describe('thread replies against Postgres', () => {
  it('POST creates a reply with parentId and threadSeq and no channel seq', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);

    const created = await reply(channelId, first.id, 'first reply');

    expect(created).toMatchObject({ parentId: first.id, threadSeq: 1, channelId });
    expect(created).not.toHaveProperty('seq');
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: created.id } });
    expect(row).toMatchObject({ seq: null, parentId: first.id, threadSeq: 1 });
  });

  it('replies stay out of the channel feed and do not move lastSeq', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    await reply(channelId, first.id, 'one');
    await reply(channelId, first.id, 'two');

    expect(await lastSeq(channelId)).toBe(1n);
    const feed = GetMessagesResponse.parse(await (await getMessages(app(), channelId)).json());
    expect(feed.messages.map((m) => m.id)).toEqual([first.id]);
    const after = GetMessagesResponse.parse(
      await (await getMessages(app(), channelId, { afterSeq: '0' })).json(),
    );
    expect(after.messages.map((m) => m.id)).toEqual([first.id]);

    // The next channel message continues the channel's numbering, untouched by the replies.
    const second = await root(channelId, 'second root');
    expect(second.seq).toBe('2');
  });

  it('a retry with the same clientMsgId returns the same reply and spends no number', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const key = randomUUIDv7();

    const original = await reply(channelId, first.id, 'once', key);
    const retried = await reply(channelId, first.id, 'changed body', key);
    const next = await reply(channelId, first.id, 'next');

    expect(retried).toEqual(original);
    expect(next.threadSeq).toBe(2);
    const stored = await stand.prisma.message.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.replyCount).toBe(2);
  });

  it('a key reused for another message is 409, between channel and thread too', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const other = await root(channelId, 'other root');
    const key = randomUUIDv7();
    await reply(channelId, first.id, 'reply', key);

    const underOtherRoot = await postReply(app(), channelId, other.id, 'reply', key);
    expect(underOtherRoot.status).toBe(409);
    expect(await errorCode(underOtherRoot)).toBe('message.client_msg_id_reused');
    const asChannelMessage = await postMessage(app(), channelId, 'reply', key);
    expect(asChannelMessage.status).toBe(409);
    const channelKey = await postReply(app(), channelId, first.id, 'x', first.clientMsgId);
    expect(channelKey.status).toBe(409);
  });

  it(`${String(PARALLEL_REPLIES)} parallel replies get threadSeq 1..${String(PARALLEL_REPLIES)} and replyCount ${String(PARALLEL_REPLIES)}`, async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);

    const responses = await Promise.all(
      Array.from({ length: PARALLEL_REPLIES }, (_, i) =>
        postReply(app(), channelId, first.id, `parallel ${String(i)}`),
      ),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL_REPLIES).fill(201));
    const created = await Promise.all(
      responses.map(async (r) => ThreadReplyResponse.parse(await r.json())),
    );
    const seqs = created.map((r) => r.threadSeq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: PARALLEL_REPLIES }, (_, i) => i + 1));
    // lastReplyAt follows the lock order: a later number never has an earlier time.
    const byNumber = [...created].sort((a, b) => a.threadSeq - b.threadSeq);
    for (let i = 1; i < byNumber.length; i += 1) {
      expect(Date.parse(byNumber[i]!.createdAt)).toBeGreaterThanOrEqual(
        Date.parse(byNumber[i - 1]!.createdAt),
      );
    }

    const page = await thread(channelId, first.id);
    expect(page.root.thread).toMatchObject({
      replyCount: PARALLEL_REPLIES,
      lastReplyAt: byNumber.at(-1)!.createdAt,
    });
    expect(page.replies.map((r) => r.threadSeq)).toEqual(seqs);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('GET pages the thread oldest first by threadSeq', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    for (const body of ['a', 'b', 'c', 'd', 'e']) await reply(channelId, first.id, body);

    const one = await thread(channelId, first.id, { limit: '2' });
    expect(one.replies.map((r) => r.body)).toEqual(['a', 'b']);
    expect(one.hasMore).toBe(true);
    const two = await thread(channelId, first.id, { afterThreadSeq: '2', limit: '2' });
    expect(two.replies.map((r) => r.body)).toEqual(['c', 'd']);
    const last = await thread(channelId, first.id, { afterThreadSeq: '4', limit: '2' });
    expect(last.replies.map((r) => r.body)).toEqual(['e']);
    expect(last.hasMore).toBe(false);
    expect(last.root.id).toBe(first.id);
  });

  it('the root reports replyCount, lastReplyAt and the newest distinct repliers in the feed', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const alone = await root(channelId, 'no replies');
    const [ann, bob, cid, dan] = await Promise.all(
      [1, 2, 3, 4].map(() => createUser(channelId, true)),
    );
    await reply(channelId, first.id, '1', undefined, ann);
    await reply(channelId, first.id, '2', undefined, bob);
    await reply(channelId, first.id, '3', undefined, ann);
    await reply(channelId, first.id, '4', undefined, cid);
    const newest = await reply(channelId, first.id, '5', undefined, dan);

    const feed = GetMessagesResponse.parse(await (await getMessages(app(), channelId)).json());
    const withThread = feed.messages.find((m) => m.id === first.id);
    expect(withThread?.thread).toEqual({
      replyCount: 5,
      lastReplyAt: newest.createdAt,
      recentReplierIds: [dan, cid, ann],
    });
    expect(feed.messages.find((m) => m.id === alone.id)).not.toHaveProperty('thread');
  });

  it('a reply to a reply is 409 thread.nested_reply; a missing root is 404', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const created = await reply(channelId, first.id, 'reply');

    const nested = await postReply(app(), channelId, created.id, 'nested');
    expect(nested.status).toBe(409);
    expect(await errorCode(nested)).toBe('thread.nested_reply');
    const missing = await postReply(app(), channelId, randomUUIDv7(), 'nowhere');
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('message.not_found');
    // A reply is not a root: its "thread" does not exist.
    expect((await getThread(app(), channelId, created.id)).status).toBe(404);
    // A root of another channel is not found under this one.
    const otherChannel = await createChannel(stand.prisma);
    expect((await postReply(app(), otherChannel, first.id, 'x')).status).toBe(404);
    expect((await getThread(app(), otherChannel, first.id)).status).toBe(404);
  });

  it('channel PATCH and DELETE do not reach a reply', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const created = await reply(channelId, first.id, 'reply');

    expect((await patchMessage(app(), channelId, created.id, 'edited', 1)).status).toBe(404);
    expect((await deleteMessage(app(), channelId, created.id)).status).toBe(404);
  });

  it('the reply routes edit and delete a reply; the count stays and the tombstone keeps its number', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const other = await root(channelId, 'other root');
    const created = await reply(channelId, first.id, 'reply');

    // Under another root the reply is not found.
    expect((await patchReply(app(), channelId, other.id, created.id, 'x', 1)).status).toBe(404);
    const edited = await patchReply(app(), channelId, first.id, created.id, 'edited', 1);
    expect(edited.status).toBe(200);
    expect(ThreadReplyResponse.parse(await edited.json())).toMatchObject({
      body: 'edited',
      version: 2,
      threadSeq: 1,
    });
    const stale = await patchReply(app(), channelId, first.id, created.id, 'again', 1);
    expect(stale.status).toBe(409);
    // A reply is not reachable as a root through the reply routes either.
    expect((await deleteReply(app(), channelId, created.id, created.id)).status).toBe(404);

    const deleted = await deleteReply(app(), channelId, first.id, created.id);
    expect(deleted.status).toBe(200);
    const page = await thread(channelId, first.id);
    expect(page.replies).toHaveLength(1);
    expect(page.replies[0]).toMatchObject({ threadSeq: 1, body: '' });
    // The count is of issued numbers: it does not go down, and the next reply gets 2.
    expect(page.root.thread?.replyCount).toBe(1);
    expect(page.root.thread?.recentReplierIds).toEqual([]);
    expect((await reply(channelId, first.id, 'next')).threadSeq).toBe(2);
  });

  it('a deleted root keeps its thread: replies stay readable and the thread stays open', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    await reply(channelId, first.id, 'before');
    expect((await deleteMessage(app(), channelId, first.id)).status).toBe(200);

    await reply(channelId, first.id, 'after');
    const page = await thread(channelId, first.id);
    expect(page.root).toMatchObject({ id: first.id, body: '', thread: { replyCount: 2 } });
    expect(page.root.deletedAt).not.toBeNull();
    expect(page.replies.map((r) => r.body)).toEqual(['before', 'after']);
  });

  it('access goes through AccessService: outsiders get 404, a read-only channel 403', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const outsider = await createUser(channelId, false);

    const read = await getThread(app(), channelId, first.id, {}, outsider);
    expect(read.status).toBe(404);
    expect(await errorCode(read)).toBe('channel.not_found');
    const write = await postReply(app(), channelId, first.id, 'x', undefined, outsider);
    expect(write.status).toBe(404);

    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date() },
    });
    const archived = await postReply(app(), channelId, first.id, 'x');
    expect(archived.status).toBe(403);
    expect(await errorCode(archived)).toBe('message.send_forbidden');
    // Reading an archived channel's thread is still allowed.
    expect((await getThread(app(), channelId, first.id)).status).toBe(200);
    const stored = await stand.prisma.message.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.replyCount).toBe(0);
    expect(DEFAULT_AUTHOR_ID).toBe(first.authorId);
  });

  it('a reply is edited and deleted by its author only: 403 to another member, 404 to an outsider', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await root(channelId);
    const { id } = await reply(channelId, first.id, 'mine');
    const row = () => stand.prisma.message.findUniqueOrThrow({ where: { id } });
    const before = await row();

    for (const [userId, status, edit, remove] of [
      [
        await createUser(channelId, true),
        403,
        'message.edit_forbidden',
        'message.delete_forbidden',
      ],
      [await createUser(channelId, false), 404, 'channel.not_found', 'channel.not_found'],
    ] as const) {
      const edited = await patchReply(app(), channelId, first.id, id, 'theirs', 1, userId);
      expect([edited.status, await errorCode(edited)]).toEqual([status, edit]);
      const removed = await deleteReply(app(), channelId, first.id, id, userId);
      expect([removed.status, await errorCode(removed)]).toEqual([status, remove]);
    }
    expect(await row()).toEqual(before);
  });
});
