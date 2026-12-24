// POST/GET messages against a real, migrated Postgres (UL-125). Run with `pnpm test:integration`
// (vitest.integration.config.ts); `pnpm test` skips this directory.
//
// The key property: concurrent sends to one channel get seq 1..N with no gaps and no duplicates,
// because the UPDATE ... RETURNING on the channel row serializes them inside each transaction.
// UL-126 adds idempotency: a retry with the same clientMsgId returns the stored message and does
// not advance channels.last_seq, also when the copies race each other.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GetMessagesResponse, MessageResponse } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { MessagesRepository } from '../../src/modules/messages/messages.repository.js';
import {
  createChannel,
  getMessages,
  patchMessage,
  postMessage,
  postReply,
  deleteMessage,
} from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const PARALLEL_SENDS = 20;
const N = String(PARALLEL_SENDS);
const PARALLEL_RETRIES = 10;

// One app is enough here; no realtime adapter, as before the stand.
const stand = useStand({ instances: ['test-api-1'], realtime: false, rateLimits: NO_RATE_LIMITS });
function newChannel(): Promise<string> {
  return createChannel(stand.prisma);
}

async function createOtherAuthor(channelId: string): Promise<string> {
  const userId = randomUUIDv7();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  await stand.prisma.user.create({
    data: {
      id: userId,
      name: 'it-other-author',
      email: 'it-other-author@users.invalid',
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { userId, workspaceId: channel.workspaceId, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({
    data: { userId, projectId: channel.projectId!, role: 'MEMBER' },
  });
  return userId;
}
function post(channelId: string, body: string, clientMsgId?: string): Promise<Response> {
  return postMessage(stand.apps[0]!, channelId, body, clientMsgId);
}

function repository(): MessagesRepository {
  return stand.apps[0]!.get(MessagesRepository);
}

async function lastSeq(channelId: string): Promise<bigint> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  return channel.lastSeq;
}

function rowsWithKey(clientMsgId: string) {
  return stand.prisma.message.findMany({ where: { clientMsgId } });
}

describe('messages against Postgres', () => {
  it('POST saves the message and returns it with seq "1"', async () => {
    const channelId = await newChannel();

    const response = await post(channelId, 'hello');

    expect(response.status).toBe(201);
    const message = MessageResponse.parse(await response.json());
    expect(message).toMatchObject({ seq: '1', channelId, authorId: DEFAULT_AUTHOR_ID });
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    expect(row.seq).toBe(1n);
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    expect(channel.lastSeq).toBe(1n);
  });

  it(`${N} parallel POSTs get seq 1..${N}, no gaps, no duplicates`, async () => {
    const channelId = await newChannel();

    const responses = await Promise.all(
      Array.from({ length: PARALLEL_SENDS }, (_, i) => post(channelId, `parallel ${String(i)}`)),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL_SENDS).fill(201));
    const created = await Promise.all(
      responses.map(async (r) => MessageResponse.parse(await r.json())),
    );
    const seqs = created.map((m) => Number(m.seq)).sort((a, b) => a - b);
    console.log(`seq of ${N} parallel POSTs, sorted: ${seqs.join(',')}`);
    expect(seqs).toEqual(Array.from({ length: PARALLEL_SENDS }, (_, i) => i + 1));

    // GET returns exactly those messages, ascending by seq.
    const list = await getMessages(stand.apps[0]!, channelId);
    expect(list.status).toBe(200);
    const { messages } = GetMessagesResponse.parse(await list.json());
    expect(messages.map((m) => m.seq)).toEqual(seqs.map(String));
    expect(new Set(messages.map((m) => m.id))).toEqual(new Set(created.map((m) => m.id)));
  });

  it('POST and GET to a missing channel return 404 and use no number', async () => {
    const missing = randomUUID();

    expect((await post(missing, 'hello')).status).toBe(404);
    expect((await getMessages(stand.apps[0]!, missing)).status).toBe(404);
  });

  it('POST to an archived channel is 403 and spends no seq, while GET still reads history', async () => {
    const channelId = await newChannel();
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const denied = await post(channelId, 'hello');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.send_forbidden' });
    expect((await getMessages(stand.apps[0]!, channelId)).status).toBe(200);
    expect(await lastSeq(channelId)).toBe(0n);
  });

  it('a retry of a message stored before archiving still gets it back; a new key is 403', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();
    const first = await post(channelId, 'before the archive', key);
    expect(first.status).toBe(201);
    const stored = MessageResponse.parse(await first.json());
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const retry = await post(channelId, 'before the archive', key);
    expect(retry.status).toBe(201);
    expect(MessageResponse.parse(await retry.json())).toEqual(stored);
    expect((await post(channelId, 'after the archive')).status).toBe(403);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('POST and GET after losing workspace membership are 404 without an existence leak', async () => {
    const channelId = await newChannel();
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.deleteMany({
      where: { workspaceId: channel.workspaceId, userId: DEFAULT_AUTHOR_ID },
    });

    expect((await post(channelId, 'hello')).status).toBe(404);
    expect((await getMessages(stand.apps[0]!, channelId)).status).toBe(404);
    expect(await lastSeq(channelId)).toBe(0n);
  });

  // The facts the insert transaction re-reads under row locks, with the real ADR-0002 rule: what
  // decides a send that raced a membership change after the service-level check passed.
  it('the in-transaction re-check reads project, channel and user facts from the rows', async () => {
    const channelId = await newChannel();
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    const access = stand.apps[0]!.get(AccessService);
    const send = (body: string) =>
      repository().create(channelId, DEFAULT_AUTHOR_ID, randomUUIDv7(), body, (facts) =>
        access.canSendMessageFacts(facts),
      );
    const membership = {
      projectId_userId: { projectId: channel.projectId!, userId: DEFAULT_AUTHOR_ID },
    };

    expect(await send('member')).toMatchObject({ created: true });

    await stand.prisma.projectMember.delete({ where: membership });
    expect(await send('left the project')).toBe('forbidden');

    await stand.prisma.projectMember.create({
      data: { projectId: channel.projectId!, userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
    });
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    expect(await send('private, not a channel member')).toBe('forbidden');

    await stand.prisma.channelMember.create({
      data: { channelId, userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
    });
    expect(await send('private member')).toMatchObject({ created: true });

    await stand.prisma.user.update({
      where: { id: DEFAULT_AUTHOR_ID },
      data: { deactivatedAt: new Date('2026-12-01T00:00:00.000Z') },
    });
    expect(await send('deactivated')).toBe('forbidden');

    // Every refusal rolled back before the seq UPDATE: only the two sends spent a number.
    expect(await lastSeq(channelId)).toBe(2n);
  });
});

describe('idempotent send (UL-126)', () => {
  it('a sequential retry returns the same message and spends no seq', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const first = await post(channelId, 'hello', key);
    const retry = await post(channelId, 'hello', key);

    expect([first.status, retry.status]).toEqual([201, 201]);
    const original = MessageResponse.parse(await first.json());
    const repeated = MessageResponse.parse(await retry.json());
    expect(repeated).toEqual(original);
    expect(original).toMatchObject({ seq: '1', clientMsgId: key });
    expect(await rowsWithKey(key)).toHaveLength(1);
    expect(await lastSeq(channelId)).toBe(1n);

    // The next new message continues the sequence without a gap.
    const next = MessageResponse.parse(await (await post(channelId, 'next')).json());
    expect(next.seq).toBe('2');
  });

  it('a retry with a different body gets the stored message back', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const original = MessageResponse.parse(await (await post(channelId, 'first', key)).json());
    const retry = await post(channelId, 'edited before retry', key);

    expect(retry.status).toBe(201);
    expect(MessageResponse.parse(await retry.json())).toEqual(original);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it(`${String(PARALLEL_RETRIES)} concurrent POSTs with one key make one row`, async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const responses = await Promise.all(
      Array.from({ length: PARALLEL_RETRIES }, () => post(channelId, 'racing', key)),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL_RETRIES).fill(201));
    const messages = await Promise.all(
      responses.map(async (r) => MessageResponse.parse(await r.json())),
    );
    expect(new Set(messages.map((m) => m.id)).size).toBe(1);
    expect(new Set(messages.map((m) => m.seq))).toEqual(new Set(['1']));
    expect(await rowsWithKey(key)).toHaveLength(1);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('exactly one of the concurrent calls reports created: true', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const results = await Promise.all(
      Array.from({ length: PARALLEL_RETRIES }, () =>
        repository().create(channelId, DEFAULT_AUTHOR_ID, key, 'racing', () => true),
      ),
    );

    const inserted = results.flatMap((r) => (r !== null && typeof r === 'object' ? [r] : []));
    expect(inserted).toHaveLength(PARALLEL_RETRIES);
    expect(inserted.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(inserted.map((r) => r.row.id)).size).toBe(1);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('the same key from another author is a different message', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();
    const OTHER_AUTHOR_ID = randomUUIDv7();
    await stand.prisma.user.create({
      data: {
        id: OTHER_AUTHOR_ID,
        name: 'it-other-author',
        email: 'it-other-author@users.invalid',
        passwordHash: '!',
        emailVerifiedAt: new Date(),
      },
    });
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.create({
      data: { userId: OTHER_AUTHOR_ID, workspaceId: channel.workspaceId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: {
        userId: OTHER_AUTHOR_ID,
        projectId: channel.projectId!,
        role: 'MEMBER',
      },
    });

    const mine = await repository().create(channelId, DEFAULT_AUTHOR_ID, key, 'mine', () => true);
    const theirs = await repository().create(channelId, OTHER_AUTHOR_ID, key, 'theirs', () => true);
    if (
      mine === null ||
      typeof mine !== 'object' ||
      theirs === null ||
      typeof theirs !== 'object'
    ) {
      throw new Error('both direct sends should succeed');
    }

    expect([mine.created, theirs.created]).toEqual([true, true]);
    expect(theirs.row.id).not.toBe(mine.row.id);
    expect([mine.row.seq, theirs.row.seq]).toEqual([1n, 2n]);
    expect(await rowsWithKey(key)).toHaveLength(2);
  });

  it('the same key racing into two channels: one 201, one 409, no seq spent by the loser', async () => {
    const channels = [await newChannel(), await newChannel()];
    const key = randomUUIDv7();

    const responses = await Promise.all(channels.map((id) => post(id, 'racing', key)));

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = channels[responses.findIndex((r) => r.status === 201)] ?? '';
    const loser = channels[responses.findIndex((r) => r.status === 409)] ?? '';
    expect(await lastSeq(winner)).toBe(1n);
    expect(await lastSeq(loser)).toBe(0n);
    expect(await rowsWithKey(key)).toHaveLength(1);
  });

  it('an uppercase key is stored and returned lowercase, so retries still match', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const first = MessageResponse.parse(
      await (await post(channelId, 'hi', key.toUpperCase())).json(),
    );
    const retry = MessageResponse.parse(await (await post(channelId, 'hi', key)).json());

    expect(first.clientMsgId).toBe(key);
    expect(retry).toEqual(first);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('a retry to the same channel written in uppercase still gets the stored message', async () => {
    const channelId = await newChannel();
    const key = randomUUIDv7();

    const first = MessageResponse.parse(await (await post(channelId, 'hi', key)).json());
    const retry = await post(channelId.toUpperCase(), 'hi', key);

    expect(retry.status).toBe(201);
    expect(MessageResponse.parse(await retry.json())).toEqual(first);
    expect(await lastSeq(channelId)).toBe(1n);
  });

  it('reusing a key in another channel returns 409 and spends no seq there', async () => {
    const firstChannel = await newChannel();
    const secondChannel = await newChannel();
    const key = randomUUIDv7();

    expect((await post(firstChannel, 'hello', key)).status).toBe(201);
    expect((await post(secondChannel, 'hello', key)).status).toBe(409);

    expect(await lastSeq(secondChannel)).toBe(0n);
    expect(await rowsWithKey(key)).toHaveLength(1);
  });
});

describe('message edits (UL-195)', () => {
  it('edits an own message, increments version and keeps seq and lastSeq unchanged', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());

    const response = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'edited',
      posted.version,
    );
    expect(response.status).toBe(200);
    const updated = MessageResponse.parse(await response.json());
    expect(updated).toMatchObject({
      id: posted.id,
      seq: posted.seq,
      body: 'edited',
      version: 2,
    });
    expect(updated.editedAt).not.toBeNull();

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('edited');
    expect(row.bodyText).toBe('edited');
    expect(row.version).toBe(2);
    expect(row.editedAt).not.toBeNull();
    expect(row.seq).toBe(BigInt(posted.seq));
    expect(await lastSeq(channelId)).toBe(1n);

    const list = GetMessagesResponse.parse(
      await (await getMessages(stand.apps[0]!, channelId)).json(),
    );
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0]).toEqual(updated);
  });

  it('forbids editing a message owned by another channel member', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const otherMessage = MessageResponse.parse(
      await (await postMessage(stand.apps[0]!, channelId, 'theirs', undefined, otherAuthor)).json(),
    );

    const denied = await patchMessage(
      stand.apps[0]!,
      channelId,
      otherMessage.id,
      'hijacked',
      otherMessage.version,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.edit_forbidden' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: otherMessage.id } });
    expect(row.body).toBe('theirs');
    expect(row.version).toBe(1);
  });

  it('returns 409 when the version is stale after a successful edit', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    const first = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'first edit',
      posted.version,
    );
    expect(first.status).toBe(200);

    const conflict = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'second edit',
      posted.version,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'message.version_conflict' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('first edit');
    expect(row.version).toBe(2);
  });

  it('lets exactly one of two parallel same-version edits succeed and the other conflict', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());

    const [a, b] = await Promise.all([
      patchMessage(stand.apps[0]!, channelId, posted.id, 'edit A', posted.version),
      patchMessage(stand.apps[0]!, channelId, posted.id, 'edit B', posted.version),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.version).toBe(2);
    const winner = row.body;
    expect(['edit A', 'edit B']).toContain(winner);
  });

  it('returns 403 after the channel is archived', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const denied = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'edited',
      posted.version,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.edit_forbidden' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('hello');
    expect(row.version).toBe(1);
  });

  it('returns 404 after losing workspace membership', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.deleteMany({
      where: { workspaceId: channel.workspaceId, userId: DEFAULT_AUTHOR_ID },
    });

    const denied = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'edited',
      posted.version,
    );
    expect(denied.status).toBe(404);

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('hello');
    expect(row.version).toBe(1);
  });

  it('returns 404 when an own message is patched through a different channel', async () => {
    const [channelA, channelB] = await Promise.all([newChannel(), newChannel()]);
    const posted = MessageResponse.parse(await (await post(channelA, 'hello')).json());

    const denied = await patchMessage(
      stand.apps[0]!,
      channelB,
      posted.id,
      'edited',
      posted.version,
    );
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'message.not_found' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.channelId).toBe(channelA);
    expect(row.body).toBe('hello');
    expect(row.version).toBe(1);
  });

  it('returns 404 when another authors message is patched through a different channel', async () => {
    const [channelA, channelB] = await Promise.all([newChannel(), newChannel()]);
    const otherAuthor = await createOtherAuthor(channelA);
    const otherMessage = MessageResponse.parse(
      await (await postMessage(stand.apps[0]!, channelA, 'theirs', undefined, otherAuthor)).json(),
    );

    const denied = await patchMessage(
      stand.apps[0]!,
      channelB,
      otherMessage.id,
      'hijacked',
      otherMessage.version,
    );
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'message.not_found' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: otherMessage.id } });
    expect(row.channelId).toBe(channelA);
    expect(row.body).toBe('theirs');
    expect(row.version).toBe(1);
  });

  it('the in-transaction re-check reads channel and membership facts from the rows', async () => {
    const channelId = await newChannel();
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    const access = stand.apps[0]!.get(AccessService);
    const edit = (version: number) =>
      repository().update(channelId, posted.id, DEFAULT_AUTHOR_ID, 'edited', version, {
        canRead: (facts) => access.canReadChannelFacts(facts),
        canSend: (facts) => access.canSendMessageFacts(facts),
      });

    expect(await edit(posted.version)).toMatchObject({ body: 'edited', version: 2 });

    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });
    expect(await edit(2)).toBe('forbidden');

    await stand.prisma.channel.update({ where: { id: channelId }, data: { archivedAt: null } });
    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: channel.projectId!, userId: DEFAULT_AUTHOR_ID } },
    });
    // Lost read access hides the message: not found, not a refused write.
    expect(await edit(2)).toBe('not_found');

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('edited');
    expect(row.version).toBe(2);
  });
});

describe('message soft-delete (UL-196)', () => {
  it('soft-deletes an own message, clears body/bodyText, keeps seq and hides text in history and pagination', async () => {
    const channelId = await newChannel();
    const first = MessageResponse.parse(await (await post(channelId, 'secret first')).json());
    const second = MessageResponse.parse(await (await post(channelId, 'second message')).json());

    const response = await deleteMessage(stand.apps[0]!, channelId, first.id);
    expect(response.status).toBe(200);
    const deleted = MessageResponse.parse(await response.json());
    expect(deleted).toMatchObject({
      id: first.id,
      seq: first.seq,
      body: '',
    });
    expect(deleted.deletedAt).not.toBeNull();

    // Row and seq stay intact in DB, while body and bodyText are wiped.
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: first.id } });
    expect(row.seq).toBe(1n);
    expect(row.body).toBe('');
    expect(row.bodyText).toBe('');
    expect(row.deletedAt).not.toBeNull();
    expect(await lastSeq(channelId)).toBe(2n);

    // Latest history GET does not leak deleted body.
    const latest = GetMessagesResponse.parse(
      await (await getMessages(stand.apps[0]!, channelId)).json(),
    );
    expect(latest.messages.map((m) => m.seq)).toEqual(['1', '2']);
    expect(latest.messages[0]).toEqual(deleted);
    expect(latest.messages[1]).toEqual(second);

    // Catch-up (afterSeq) and scroll-back (beforeSeq) pagination do not leak deleted body either.
    const after = GetMessagesResponse.parse(
      await (await getMessages(stand.apps[0]!, channelId, { afterSeq: '0' })).json(),
    );
    expect(after.messages[0]?.body).toBe('');
    expect(after.messages[0]?.deletedAt).toBe(deleted.deletedAt);

    const before = GetMessagesResponse.parse(
      await (await getMessages(stand.apps[0]!, channelId, { beforeSeq: '2' })).json(),
    );
    expect(before.messages).toHaveLength(1);
    expect(before.messages[0]?.body).toBe('');
    expect(before.messages[0]?.deletedAt).toBe(deleted.deletedAt);
  });

  it('is idempotent when deleting an already deleted own message', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());

    const firstDelete = await deleteMessage(stand.apps[0]!, channelId, posted.id);
    expect(firstDelete.status).toBe(200);
    const firstTombstone = MessageResponse.parse(await firstDelete.json());

    const secondDelete = await deleteMessage(stand.apps[0]!, channelId, posted.id);
    expect(secondDelete.status).toBe(200);
    const secondTombstone = MessageResponse.parse(await secondDelete.json());

    expect(secondTombstone).toEqual(firstTombstone);
  });

  it('forbids deleting a message owned by another channel member (403)', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const otherMessage = MessageResponse.parse(
      await (await postMessage(stand.apps[0]!, channelId, 'theirs', undefined, otherAuthor)).json(),
    );

    const denied = await deleteMessage(stand.apps[0]!, channelId, otherMessage.id);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: otherMessage.id } });
    expect(row.body).toBe('theirs');
    expect(row.deletedAt).toBeNull();
  });

  it('returns 404 when trying to edit an already deleted message', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    expect((await deleteMessage(stand.apps[0]!, channelId, posted.id)).status).toBe(200);

    const editDenied = await patchMessage(
      stand.apps[0]!,
      channelId,
      posted.id,
      'revived',
      posted.version,
    );
    expect(editDenied.status).toBe(404);
    expect(await editDenied.json()).toMatchObject({ code: 'message.not_found' });
  });

  it('returns 403 after the channel is archived', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const denied = await deleteMessage(stand.apps[0]!, channelId, posted.id);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('hello');
    expect(row.deletedAt).toBeNull();
  });

  it('bumps version and drops editedAt, so a stale live copy is older than the tombstone', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    const edited = MessageResponse.parse(
      await (
        await patchMessage(stand.apps[0]!, channelId, posted.id, 'edited', posted.version)
      ).json(),
    );
    expect(edited).toMatchObject({ version: 2, editedAt: expect.any(String) as string });

    const deleted = MessageResponse.parse(
      await (await deleteMessage(stand.apps[0]!, channelId, posted.id)).json(),
    );
    expect(deleted).toMatchObject({ version: 3, editedAt: null, body: '' });
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.version).toBe(3);

    // A repeated delete is idempotent: it bumps nothing.
    const again = MessageResponse.parse(
      await (await deleteMessage(stand.apps[0]!, channelId, posted.id)).json(),
    );
    expect(again).toEqual(deleted);
  });

  it('returns 404 after losing workspace membership', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.deleteMany({
      where: { workspaceId: channel.workspaceId, userId: DEFAULT_AUTHOR_ID },
    });

    const denied = await deleteMessage(stand.apps[0]!, channelId, posted.id);
    expect(denied.status).toBe(404);

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('hello');
    expect(row.deletedAt).toBeNull();
  });

  it('returns 404 when an own message is deleted through a different channel', async () => {
    const [channelA, channelB] = await Promise.all([newChannel(), newChannel()]);
    const posted = MessageResponse.parse(await (await post(channelA, 'hello')).json());

    const denied = await deleteMessage(stand.apps[0]!, channelB, posted.id);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'message.not_found' });

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.channelId).toBe(channelA);
    expect(row.body).toBe('hello');
    expect(row.deletedAt).toBeNull();
  });

  it("forbids deleting another member's message that is already deleted (403, not a tombstone)", async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const otherMessage = MessageResponse.parse(
      await (await postMessage(stand.apps[0]!, channelId, 'theirs', undefined, otherAuthor)).json(),
    );
    const ownDelete = await deleteMessage(stand.apps[0]!, channelId, otherMessage.id, otherAuthor);
    expect(ownDelete.status).toBe(200);

    const denied = await deleteMessage(stand.apps[0]!, channelId, otherMessage.id);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });
  });

  it('a concurrent PATCH and DELETE on one row: the delete wins, the edit is 200 before it or 404 after', async () => {
    const channelId = await newChannel();
    const posted = MessageResponse.parse(await (await post(channelId, 'hello')).json());

    const [edit, remove] = await Promise.all([
      patchMessage(stand.apps[0]!, channelId, posted.id, 'raced', posted.version),
      deleteMessage(stand.apps[0]!, channelId, posted.id),
    ]);
    expect(remove.status).toBe(200);
    // The rows are locked in turn: an edit that commits first is followed by the delete; an edit
    // that runs after it finds a tombstone, which is "not found" (never a version conflict).
    expect([200, 404]).toContain(edit.status);
    if (edit.status === 404) {
      expect(await edit.json()).toMatchObject({ code: 'message.not_found' });
    }

    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: posted.id } });
    expect(row.body).toBe('');
    expect(row.bodyText).toBe('');
    expect(row.deletedAt).not.toBeNull();
    expect(row.version).toBe(edit.status === 200 ? 3 : 2);
    expect(MessageResponse.parse(await remove.json())).toMatchObject({
      version: row.version,
      body: '',
      editedAt: null,
    });
  });
});

describe('channel managers delete other members’ messages (UL-478)', () => {
  async function setWorkspaceRole(channelId: string, userId: string, role: 'OWNER' | 'ADMIN') {
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: channel.workspaceId, userId } },
      data: { role },
    });
  }

  async function postAs(channelId: string, userId: string, body: string) {
    return MessageResponse.parse(
      await (await postMessage(stand.apps[0]!, channelId, body, undefined, userId)).json(),
    );
  }

  it.each(['ADMIN', 'OWNER'] as const)(
    "a workspace %s deletes another member's message: 200, tombstone marked deletedByModerator",
    async (role) => {
      const channelId = await newChannel();
      const otherAuthor = await createOtherAuthor(channelId);
      await setWorkspaceRole(channelId, DEFAULT_AUTHOR_ID, role);
      const theirs = await postAs(channelId, otherAuthor, 'spam');

      const response = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
      expect(response.status).toBe(200);
      const tombstone = MessageResponse.parse(await response.json());
      expect(tombstone).toMatchObject({
        id: theirs.id,
        authorId: otherAuthor,
        body: '',
        version: theirs.version + 1,
        editedAt: null,
        deletedByModerator: true,
      });
      expect(tombstone.deletedAt).not.toBeNull();

      const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: theirs.id } });
      expect(row).toMatchObject({ body: '', bodyText: '', deletedById: DEFAULT_AUTHOR_ID });

      // Everyone reading the history sees the moderated tombstone.
      const history = GetMessagesResponse.parse(
        await (await getMessages(stand.apps[0]!, channelId)).json(),
      );
      expect(history.messages).toEqual([tombstone]);

      // Idempotent: a repeat (by the admin or by the author) returns the same tombstone.
      const again = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
      expect(again.status).toBe(200);
      expect(MessageResponse.parse(await again.json())).toEqual(tombstone);
      const byAuthor = await deleteMessage(stand.apps[0]!, channelId, theirs.id, otherAuthor);
      expect(byAuthor.status).toBe(200);
      expect(MessageResponse.parse(await byAuthor.json())).toEqual(tombstone);
    },
  );

  it("a member deleting another member's message still gets 403 and changes nothing", async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const mine = await postAs(channelId, DEFAULT_AUTHOR_ID, 'mine');

    const denied = await deleteMessage(stand.apps[0]!, channelId, mine.id, otherAuthor);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: mine.id } });
    expect(row).toMatchObject({ body: 'mine', deletedAt: null, deletedById: null });
  });

  it('an author deleting their own message keeps deletedByModerator false, also as an admin', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const theirs = await postAs(channelId, otherAuthor, 'theirs');
    await setWorkspaceRole(channelId, DEFAULT_AUTHOR_ID, 'ADMIN');
    const mine = await postAs(channelId, DEFAULT_AUTHOR_ID, 'mine');

    const own = MessageResponse.parse(
      await (await deleteMessage(stand.apps[0]!, channelId, theirs.id, otherAuthor)).json(),
    );
    expect(own).toMatchObject({ body: '', deletedByModerator: false });
    const adminOwn = MessageResponse.parse(
      await (await deleteMessage(stand.apps[0]!, channelId, mine.id)).json(),
    );
    expect(adminOwn).toMatchObject({ body: '', deletedByModerator: false });

    // The admin repeating the author's delete gets the author's tombstone back unchanged.
    const repeat = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
    expect(repeat.status).toBe(200);
    expect(MessageResponse.parse(await repeat.json())).toEqual(own);
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.deletedById).toBe(otherAuthor);
  });

  async function expectModerated(channelId: string, messageId: string) {
    const response = await deleteMessage(stand.apps[0]!, channelId, messageId);
    expect(response.status).toBe(200);
    expect(MessageResponse.parse(await response.json())).toMatchObject({
      body: '',
      deletedByModerator: true,
    });
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: messageId } });
    expect(row.deletedById).toBe(DEFAULT_AUTHOR_ID);
  }

  it("a channel admin of a private channel deletes another member's message (workspace member)", async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    await stand.prisma.channelMember.createMany({
      data: [
        { channelId, userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' },
        { channelId, userId: otherAuthor, role: 'MEMBER' },
      ],
    });
    const theirs = await postAs(channelId, otherAuthor, 'private spam');

    await expectModerated(channelId, theirs.id);
  });

  it("a project admin deletes another member's message in a public channel of the project", async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const { projectId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
    });
    await stand.prisma.projectMember.update({
      where: { projectId_userId: { projectId: projectId!, userId: DEFAULT_AUTHOR_ID } },
      data: { role: 'ADMIN' },
    });
    const theirs = await postAs(channelId, otherAuthor, 'public spam');

    await expectModerated(channelId, theirs.id);
  });

  it("a channel admin of a public channel deletes another member's message", async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    await stand.prisma.channelMember.create({
      data: { channelId, userId: DEFAULT_AUTHOR_ID, role: 'ADMIN' },
    });
    const theirs = await postAs(channelId, otherAuthor, 'public spam');

    await expectModerated(channelId, theirs.id);
  });

  it('a private channel member without any admin role still gets 403', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    await stand.prisma.channelMember.createMany({
      data: [
        { channelId, userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
        { channelId, userId: otherAuthor, role: 'ADMIN' },
      ],
    });
    const theirs = await postAs(channelId, otherAuthor, 'private');

    const denied = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });
  });

  it('an admin who cannot read a private channel gets 404 and the message stays', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    await stand.prisma.channelMember.create({
      data: { channelId, userId: otherAuthor, role: 'ADMIN' },
    });
    const theirs = await postAs(channelId, otherAuthor, 'private');
    // The workspace admin is in the project, but not a member of the private channel.
    await setWorkspaceRole(channelId, DEFAULT_AUTHOR_ID, 'ADMIN');

    const denied = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
    expect(denied.status).toBe(404);
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row).toMatchObject({ body: 'private', deletedAt: null });
  });

  it('an admin outside the project of a public channel gets 404', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const theirs = await postAs(channelId, otherAuthor, 'public');
    await setWorkspaceRole(channelId, DEFAULT_AUTHOR_ID, 'OWNER');
    await stand.prisma.projectMember.deleteMany({ where: { userId: DEFAULT_AUTHOR_ID } });

    const denied = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
    expect(denied.status).toBe(404);
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.deletedAt).toBeNull();
  });

  it("deletes in a DM whose peer was deactivated: the admin the peer's message, the author their own", async () => {
    const publicChannelId = await newChannel();
    const peer = await createOtherAuthor(publicChannelId);
    const { workspaceId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: publicChannelId },
    });
    const dm = await stand.prisma.channel.create({
      data: {
        type: 'DM',
        workspaceId,
        createdById: DEFAULT_AUTHOR_ID,
        dmKey: `${workspaceId}:${[DEFAULT_AUTHOR_ID, peer].sort().join(':')}`,
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
            { userId: peer, role: 'MEMBER' },
          ],
        },
      },
    });
    const theirs = await postAs(dm.id, peer, 'from the peer');
    const mine = await postAs(dm.id, DEFAULT_AUTHOR_ID, 'mine');
    await setWorkspaceRole(dm.id, DEFAULT_AUTHOR_ID, 'ADMIN');
    await stand.prisma.user.update({ where: { id: peer }, data: { deactivatedAt: new Date() } });
    // Sending is closed in such a DM (ADR-0002 §4); deleting is not (§7).
    expect((await post(dm.id, 'more')).status).toBe(403);

    const moderated = await deleteMessage(stand.apps[0]!, dm.id, theirs.id);
    expect(moderated.status).toBe(200);
    expect(MessageResponse.parse(await moderated.json())).toMatchObject({
      body: '',
      deletedByModerator: true,
    });
    const own = await deleteMessage(stand.apps[0]!, dm.id, mine.id);
    expect(own.status).toBe(200);
    expect(MessageResponse.parse(await own.json())).toMatchObject({
      body: '',
      deletedByModerator: false,
    });
  });

  it('an admin cannot delete in an archived channel (403)', async () => {
    const channelId = await newChannel();
    const otherAuthor = await createOtherAuthor(channelId);
    const theirs = await postAs(channelId, otherAuthor, 'archived');
    await setWorkspaceRole(channelId, DEFAULT_AUTHOR_ID, 'ADMIN');
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });

    const denied = await deleteMessage(stand.apps[0]!, channelId, theirs.id);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'message.delete_forbidden' });
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.deletedAt).toBeNull();
  });
});

describe('a window around a seq (UL-233)', () => {
  async function channelWith(count: number): Promise<string> {
    const channelId = await newChannel();
    for (let index = 1; index <= count; index += 1) {
      expect((await post(channelId, `m${String(index)}`)).status).toBe(201);
    }
    return channelId;
  }

  async function around(channelId: string, query: Record<string, string>) {
    const response = await getMessages(stand.apps[0]!, channelId, query);
    expect(response.status).toBe(200);
    return GetMessagesResponse.parse(await response.json());
  }

  it('returns the older half and the rest from the seq on, with a flag for each side', async () => {
    const channelId = await channelWith(20);

    const page = await around(channelId, { aroundSeq: '10', limit: '6' });

    expect(page.messages.map((message) => message.seq)).toEqual(['7', '8', '9', '10', '11', '12']);
    expect(page.hasMore).toBe(true);
    expect(page.hasMoreAfter).toBe(true);
  });

  it('near the start and at the tail it says there is nothing more on that side', async () => {
    const channelId = await channelWith(5);

    // limit 8 splits 4 older + 4 from the target on: one older exists, and 2–5 fit the newer half.
    const start = await around(channelId, { aroundSeq: '2', limit: '8' });
    expect(start.messages.map((message) => message.seq)).toEqual(['1', '2', '3', '4', '5']);
    expect(start).toMatchObject({ hasMore: false, hasMoreAfter: false });

    // A seq past the end (a read pointer ahead of a just-deleted tail) gives the tail.
    const past = await around(channelId, { aroundSeq: '99', limit: '4' });
    expect(past.messages.map((message) => message.seq)).toEqual(['4', '5']);
    expect(past).toMatchObject({ hasMore: true, hasMoreAfter: false });
  });

  it('pages continue from the window both ways with beforeSeq and afterSeq', async () => {
    const channelId = await channelWith(12);
    const window = await around(channelId, { aroundSeq: '6', limit: '4' });
    expect(window.messages.map((message) => message.seq)).toEqual(['4', '5', '6', '7']);

    const older = await around(channelId, { beforeSeq: '4', limit: '4' });
    const newer = await around(channelId, { afterSeq: '7', limit: '4' });

    expect(older.messages.map((message) => message.seq)).toEqual(['1', '2', '3']);
    expect(newer.messages.map((message) => message.seq)).toEqual(['8', '9', '10', '11']);
    expect(newer.hasMore).toBe(true);
  });

  it('does not send hasMoreAfter for the other cursors', async () => {
    const channelId = await channelWith(2);

    expect(await around(channelId, {})).not.toHaveProperty('hasMoreAfter');
  });

  it('rejects aroundSeq with another cursor and a zero aroundSeq', async () => {
    const channelId = await channelWith(1);

    for (const query of [{ aroundSeq: '1', afterSeq: '0' }, { aroundSeq: '0' }]) {
      const response = await getMessages(stand.apps[0]!, channelId, query);
      expect(response.status).toBe(400);
    }
  });

  it('a channel the caller cannot read is 404, around a seq too', async () => {
    const response = await getMessages(stand.apps[0]!, randomUUID(), { aroundSeq: '1' });
    expect(response.status).toBe(404);
  });
});

describe('a window around a message id (UL-861)', () => {
  async function send(channelId: string, body: string): Promise<MessageResponse> {
    const response = await post(channelId, body);
    expect(response.status).toBe(201);
    return MessageResponse.parse(await response.json());
  }

  async function sendMany(channelId: string, count: number): Promise<MessageResponse[]> {
    const sent: MessageResponse[] = [];
    for (let index = 1; index <= count; index += 1) {
      sent.push(await send(channelId, `m${String(index)}`));
    }
    return sent;
  }

  function around(channelId: string, query: Parameters<typeof getMessages>[2]): Promise<Response> {
    return getMessages(stand.apps[0]!, channelId, query);
  }

  /** A second PUBLIC channel of the same project: the caller can read both. */
  async function siblingOf(channelId: string): Promise<string> {
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    const sibling = await stand.prisma.channel.create({
      data: {
        type: 'PUBLIC',
        name: `it-${randomUUID()}`,
        createdById: DEFAULT_AUTHOR_ID,
        workspaceId: channel.workspaceId,
        projectId: channel.projectId,
      },
    });
    return sibling.id;
  }

  it('answers exactly what aroundSeq answers for the seq of that message', async () => {
    const channelId = await newChannel();
    const sent = await sendMany(channelId, 12);
    const target = sent[2]!;

    const byId = await around(channelId, { aroundMessageId: target.id, limit: '4' });
    const bySeq = await around(channelId, { aroundSeq: target.seq, limit: '4' });

    expect([byId.status, bySeq.status]).toEqual([200, 200]);
    const body = await byId.text();
    expect(body).toBe(await bySeq.text());
    const page = GetMessagesResponse.parse(JSON.parse(body));
    expect(page.messages.map((message) => message.seq)).toEqual(['1', '2', '3', '4']);
    expect(page).toMatchObject({ hasMore: false, hasMoreAfter: true });
    // The letter case of the id does not matter.
    const upper = await around(channelId, {
      aroundMessageId: target.id.toUpperCase(),
      limit: '4',
    });
    expect(await upper.text()).toBe(body);
  });

  it('opens on a deleted message: its tombstone keeps the seq', async () => {
    const channelId = await newChannel();
    const sent = await sendMany(channelId, 3);
    const target = sent[1]!;
    expect((await deleteMessage(stand.apps[0]!, channelId, target.id)).status).toBe(200);

    const response = await around(channelId, { aroundMessageId: target.id });

    expect(response.status).toBe(200);
    const page = GetMessagesResponse.parse(await response.json());
    const found = page.messages.find((message) => message.id === target.id);
    expect(found).toMatchObject({ seq: target.seq, body: '' });
    expect(found?.deletedAt).not.toBeNull();
  });

  it('a message of another channel or workspace, a reply and an unknown id give one 404', async () => {
    const channelId = await newChannel();
    const root = await send(channelId, 'root');
    const elsewhere = await send(await siblingOf(channelId), 'in the next channel');
    // The caller can read that one too: `newChannel` makes a workspace of its own.
    const abroad = await send(await newChannel(), 'in another workspace');
    const replied = await postReply(stand.apps[0]!, channelId, root.id, 'a reply');
    expect(replied.status).toBe(201);
    const reply = (await replied.json()) as { id: string };

    const bodies: unknown[] = [];
    for (const id of [elsewhere.id, abroad.id, reply.id, randomUUIDv7()]) {
      const response = await around(channelId, { aroundMessageId: id });
      expect(response.status).toBe(404);
      bodies.push(await response.json());
    }

    expect(bodies[0]).toMatchObject({ code: 'message.not_found' });
    expect(bodies).toEqual(bodies.map(() => bodies[0]));
  });

  it('a removed member gets the channel 404 for a real id and an unknown one alike', async () => {
    const channelId = await newChannel();
    const target = await send(channelId, 'secret');
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.workspaceMember.deleteMany({
      where: { workspaceId: channel.workspaceId, userId: DEFAULT_AUTHOR_ID },
    });

    const real = await around(channelId, { aroundMessageId: target.id });
    const unknown = await around(channelId, { aroundMessageId: randomUUIDv7() });

    expect([real.status, unknown.status]).toEqual([404, 404]);
    const body: unknown = await real.json();
    expect(body).toMatchObject({ code: 'channel.not_found' });
    expect(await unknown.json()).toEqual(body);
  });

  it('a private channel the caller is not in answers the channel 404 for its real message', async () => {
    const channelId = await newChannel();
    const target = await send(channelId, 'private now');
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });

    const response = await around(channelId, { aroundMessageId: target.id });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
  });

  it('rejects another cursor next to it and an id that is not a uuid', async () => {
    const channelId = await newChannel();
    const target = await send(channelId, 'one');

    for (const query of [
      { aroundMessageId: target.id, aroundSeq: '1' },
      { aroundMessageId: target.id, afterSeq: '0' },
      { aroundMessageId: target.id, beforeSeq: '2' },
      { aroundMessageId: 'not-a-uuid' },
    ]) {
      expect((await around(channelId, query)).status).toBe(400);
    }
  });
});
