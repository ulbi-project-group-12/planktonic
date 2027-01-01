// UL-390, UL-1089: a thread is in the AI search index as chunks of its own. The routes write the events, a
// changed or deleted text leaves in its own transaction, and only readers of the channel find the
// thread. `ai reindex-channel` indexes the threads no event told of. Real Postgres and Redis, a fake
// embeddings server. No worker runs here: a job runs only where a test calls `rebuild` or `reindex`.
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ThreadReplyResponse } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiChunkRepository, threadSource } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { ThreadIndexHandler } from '../../src/modules/ai/index/thread-index.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FakeEmbeddings, fakeEmbedding } from '../fixtures/fake-embeddings.js';
import { deleteMessage, deleteReply, patchMessage, patchReply, postReply } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);
const fake = new FakeEmbeddings();
const SECRET = 'int-message-text-ul390-8e1b';
/** The text of the nth reply; the full stop keeps 1 from matching 15. */
const textOf = (n: number) => `${SECRET} ${String(n)}.`;
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;

let gate: ProviderGate;
let embedder: AiEmbedder;
let f: SearchFixture;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(async () => {
  fake.reset();
  // A window no real minute boundary can cross.
  const url = app().get(ConfigService).getOrThrow<string>('REDIS_URL');
  gate = new ProviderGate(url, settingsStub(), { windowMs: 10_000_000_000_000 });
  embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'int-test-key',
      model: 'fake-embed',
      batchSize: 10,
      limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 1 },
    },
    gate,
  );
  f = await fixture();
});
afterEach(() => {
  gate.onApplicationShutdown();
});

type Data = Record<string, string>;

/** One job from start to end, without BullMQ. */
function job(data: Data, name = 'reindex-thread'): Promise<AiIndexResult> {
  const repository = new AiChunkRepository(prisma());
  const processor = new AiIndexProcessor(
    [new ThreadIndexHandler(repository, embedder), new ChannelIndexHandler(repository, embedder)],
    embedder,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  const fakeJob = { name, data, updateData: () => Promise.resolve() };
  return processor.process(fakeJob as unknown as Job<Data>);
}

const events = async () => {
  const rows = await stand.prisma.outbox.findMany({ where: { type: 'ai.index.thread' } });
  return rows.map(({ payload }) => payload as Data);
};

/** Runs the job of the events written since the last call; returns its result and what it sent. */
async function rebuild() {
  const written = await events();
  const last = written.toSorted((a, b) => Number(a.threadSeq) - Number(b.threadSeq)).at(-1);
  expect(last).toBeDefined();
  await stand.prisma.outbox.deleteMany();
  fake.requests.length = 0;
  const result = await job(last!);
  return { result, sent: fake.inputs.flat() };
}

const chunks = () =>
  stand.prisma.aiChunk.findMany({ orderBy: [{ windowSeq: 'asc' }, { part: 'asc' }] });

async function reply(channelId: string, rootId: string, body: string): Promise<string> {
  const response = await postReply(app(), channelId, rootId, body);
  expect(response.status).toBe(201);
  return ThreadReplyResponse.parse(await response.json()).id;
}

/** A root and `count` replies, all of them in the index, and no event. */
async function indexed(count: number, channelId = f.publicChannelId) {
  const { id: rootId } = await send(channelId, `${SECRET} root.`);
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) ids.push(await reply(channelId, rootId, textOf(n)));
  await rebuild();
  const held = (await chunks()).flatMap(({ messageIds }) => messageIds);
  for (const id of [rootId, ...ids]) expect(held).toContain(id);
  return { channelId, rootId, ids };
}

const backendPid = async (tx: Pick<typeof stand.prisma, '$queryRaw'>) => {
  const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
  return pid;
};
const someoneWaitsFor = (pid: number) =>
  waitFor(async () => {
    const waiting = await stand.prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    expect(waiting).toHaveLength(1);
  });

/** What a question of this user finds. */
function searchHits(userId: string) {
  const repository = new AiRetrievalRepository(prisma());
  return new AiRetrievalService(app().get(AccessService), repository, embedder).search({
    userId,
    scope: { workspaceId: f.workspaceId, projectId: null, channelId: null },
    question: 'reply',
    confirmSend: () => Promise.resolve(),
  });
}

describe('a reply', () => {
  it('has its thread indexed as one row with the scope of the channel', async () => {
    const { id: rootId } = await send(f.publicChannelId, `${SECRET} root.`);
    expect(await events()).toEqual([]);
    const ids = [
      await reply(f.publicChannelId, rootId, textOf(1)),
      await reply(f.publicChannelId, rootId, textOf(2)),
    ];
    const names = { channelId: f.publicChannelId, rootId };
    const written = await events();
    expect(written).toHaveLength(2);
    expect(written).toEqual(
      expect.arrayContaining([
        { ...names, threadSeq: '1' },
        { ...names, threadSeq: '2' },
      ]),
    );

    const { result, sent } = await rebuild();

    expect(result).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
    expect(JSON.stringify([written, result])).not.toContain(SECRET);
    const [row, ...more] = await chunks();
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      sourceType: 'THREAD',
      sourceId: rootId,
      windowSeq: 1n,
      part: 0,
      channelId: f.publicChannelId,
      projectId: f.projectId,
      workspaceId: f.workspaceId,
      messageIds: [rootId, ...ids],
      content: sent[0],
    });
    const [stored] = await stand.prisma.$queryRaw<{ embedding: string }[]>`
      SELECT embedding::text AS embedding FROM ai_chunks`;
    expect(JSON.parse(stored!.embedding)).toEqual(fakeEmbedding(sent[0]!).map(Math.fround));
  });

  it('that is edited or deleted costs one block, and its old text goes at once', async () => {
    const { channelId, rootId, ids } = await indexed(21);
    expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([1n, 21n]);

    const edited = await patchReply(app(), channelId, rootId, ids[4]!, 'edited', 1);
    expect(edited.status).toBe(200);
    // Before any job.
    expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([21n]);
    expect(await events()).toEqual([{ channelId, rootId, threadSeq: '5' }]);
    const afterEdit = await rebuild();
    expect(afterEdit.sent).toEqual([expect.stringContaining('\nedited\n')]);
    expect(afterEdit.sent[0]).not.toContain(textOf(5));

    expect((await deleteReply(app(), channelId, rootId, ids[20]!)).status).toBe(200);
    expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([1n]);
    // The only reply of its block: nothing is left to embed.
    expect((await rebuild()).sent).toEqual([]);
    expect((await chunks()).map(({ messageIds }) => messageIds)).toEqual([
      [rootId, ...ids.slice(0, 20)],
    ]);
  });

  it('a retry of which is stored already writes no second event', async () => {
    const { id: rootId } = await send(f.publicChannelId, 'root');
    const key = '0198c1a2-0000-7000-8000-0000000003a0';
    for (const status of [201, 201]) {
      const sent = await postReply(app(), f.publicChannelId, rootId, 'once', key);
      expect(sent.status).toBe(status);
    }
    expect(await events()).toHaveLength(1);
  });

  it('is indexed in a thread of a standup, but not the post and the answers', async () => {
    const { id: rootId } = await send(f.publicChannelId, 'standup words');
    const answer = await reply(f.publicChannelId, rootId, 'answer words');
    await stand.prisma.message.updateMany({
      where: { id: { in: [rootId, answer] } },
      data: { kind: 'STANDUP' },
    });
    await rebuild();
    expect(await chunks()).toEqual([]);
    expect(fake.requests).toHaveLength(0);

    const comment = await reply(f.publicChannelId, rootId, 'a comment');
    const { sent } = await rebuild();

    expect(sent).toEqual([expect.not.stringMatching(/standup words|answer words/)]);
    expect(await chunks()).toMatchObject([{ messageIds: [comment] }]);
  });

  it('in a direct or group conversation queues nothing', async () => {
    for (const type of ['DM', 'GROUP'] as const) {
      const channelId = await conversation(f, type, [await member(f)]);
      const { id: rootId } = await send(channelId, 'root');
      const id = await reply(channelId, rootId, 'words');
      expect((await patchReply(app(), channelId, rootId, id, 'edited', 1)).status).toBe(200);
      expect((await patchMessage(app(), channelId, rootId, 'edited', 1)).status).toBe(200);
      expect((await deleteReply(app(), channelId, rootId, id)).status).toBe(200);
      // An event that should not exist still sends nothing.
      expect(await job({ channelId, rootId, threadSeq: '1' })).toMatchObject({
        outcome: 'SKIPPED',
      });
    }
    expect(await events()).toEqual([]);
    expect(fake.requests).toHaveLength(0);
    expect(await chunks()).toEqual([]);
  });
});

describe('the root', () => {
  it('that is deleted takes every row with it, and no later row names it', async () => {
    const { channelId, rootId, ids } = await indexed(21);

    expect((await deleteMessage(app(), channelId, rootId)).status).toBe(200);
    expect(await chunks()).toEqual([]);
    expect(await events()).toEqual([{ channelId, rootId, threadSeq: '1' }]);

    const later = await reply(channelId, rootId, 'later');
    const { sent } = await rebuild();
    expect(sent.join()).not.toContain(`${SECRET} root.`);
    expect((await chunks()).map(({ messageIds }) => messageIds)).toEqual([
      ids.slice(0, 20),
      [ids[20], later],
    ]);
  });

  it('that is edited has its thread built again', async () => {
    const { channelId, rootId } = await indexed(1);
    expect((await patchMessage(app(), channelId, rootId, 'new root', 1)).status).toBe(200);
    expect(await chunks()).toEqual([]);
    expect((await rebuild()).sent).toEqual([expect.stringMatching(/\nnew root\n/)]);
  });

  it('gives the text it forwards only when that comes from a channel of the workspace', async () => {
    const direct = await conversation(f, 'DM', [await member(f)]);
    const open = await privateChannel(f);
    for (const [from, isSent] of [
      [direct, false],
      [open, true],
    ] as const) {
      const { id: rootId } = await send(f.publicChannelId, 'the note');
      await stand.prisma.message.update({
        where: { id: rootId },
        data: { forwardedBody: 'forwarded words', forwardedChannelId: from },
      });
      await reply(f.publicChannelId, rootId, 'a reply');

      const { sent } = await rebuild();

      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('the note');
      expect(sent[0]!.includes('forwarded words')).toBe(isSent);
      const row = await stand.prisma.aiChunk.findFirstOrThrow({ where: { sourceId: rootId } });
      expect(row.content).toBe(sent[0]);
    }
  });
});

describe('ai reindex-channel', () => {
  const uuid = (n: number) => `0198c1a2-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const at = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 1000);
  /** A thread older than UL-390: its replies are in the table, and no event tells of them. */
  async function oldThread(count: number, { channelId = f.publicChannelId, first = 1000 } = {}) {
    const { id: rootId } = await send(channelId, `${SECRET} root.`);
    const ids = Array.from({ length: count }, (_, index) => uuid(first + index));
    await stand.prisma.message.createMany({
      data: ids.map((id, index) => ({
        id,
        channelId,
        parentId: rootId,
        threadSeq: index + 1,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: id,
        body: textOf(index + 1),
        bodyText: textOf(index + 1),
        createdAt: at(index),
      })),
    });
    await stand.prisma.message.update({
      where: { id: rootId },
      data: { replyCount: count, lastReplyAt: at(count) },
    });
    await stand.prisma.outbox.deleteMany();
    return { channelId, rootId, ids };
  }
  async function reindex(channelId = f.publicChannelId) {
    fake.requests.length = 0;
    const result = await job({ channelId }, 'reindex-channel');
    return { result, sent: fake.inputs.flat() };
  }
  const threadRows = async (sourceId: string) =>
    (await chunks()).filter((row) => row.sourceType === 'THREAD' && row.sourceId === sourceId);
  const repliesIn = async (rootId: string) =>
    (await threadRows(rootId)).flatMap(({ messageIds }) =>
      messageIds.filter((id) => id !== rootId),
    );

  it('indexes every block of threads no event told of, and sends nothing again', async () => {
    const long = await oldThread(230);
    const headless = await oldThread(2, { first: 2000 });
    const change = { body: '', bodyText: '', deletedAt: at(9000) };
    await stand.prisma.message.update({ where: { id: headless.rootId }, data: change });
    await send(f.publicChannelId, 'no replies');

    const { result } = await reindex();

    expect(result).toMatchObject({ outcome: 'DONE', threads: 2, upToSeq: '3' });
    expect((await threadRows(long.rootId)).map(({ windowSeq }) => windowSeq)).toEqual(
      Array.from({ length: 12 }, (_, block) => BigInt(block * 20 + 1)),
    );
    expect(await repliesIn(long.rootId)).toEqual(long.ids);
    expect((await threadRows(headless.rootId)).map(({ messageIds }) => messageIds)).toEqual([
      headless.ids,
    ]);
    expect(await reindex()).toMatchObject({ result: { outcome: 'DONE', threads: 2 }, sent: [] });

    // Fewer rows than one search returns, so a reader finds each reply of the long thread.
    const hits = (await searchHits(await member(f))).filter(
      ({ sourceId }) => sourceId === long.rootId,
    );
    expect(new Set(hits.flatMap(({ messageIds }) => messageIds))).toEqual(
      new Set([long.rootId, ...long.ids]),
    );
  });

  it('takes out what an old api left and replaces the rows of another model', async () => {
    const { rootId, ids } = await oldThread(45);
    const emptied = await oldThread(1, { first: 2000 });
    await reindex();
    // Not through the routes: those remove the rows themselves (UL-389).
    await stand.prisma.message.update({ where: { id: ids[4]! }, data: { bodyText: 'edited' } });
    await stand.prisma.message.updateMany({
      where: { id: { in: [...ids.slice(20, 40), ...emptied.ids] } },
      data: { body: '', bodyText: '', deletedAt: at(9000) },
    });
    const block = { sourceId: rootId, windowSeq: 41n };
    await stand.prisma.aiChunk.updateMany({
      where: block,
      data: { model: 'former', contentHash: 'f'.repeat(64) },
    });

    const { result, sent } = await reindex();

    expect(result).toMatchObject({ outcome: 'DONE', threads: 2, counts: { deleted: 2 } });
    expect(sent).toHaveLength(2);
    const rows = await threadRows(rootId);
    expect(rows.map(({ windowSeq }) => windowSeq)).toEqual([1n, 41n]);
    expect(rows[0]!.content).toContain('\nedited\n');
    expect(rows[0]!.content).not.toContain(textOf(5));
    expect(await stand.prisma.aiChunk.count({ where: { model: 'former' } })).toBe(0);
    expect(await threadRows(emptied.rootId)).toEqual([]);
  });

  it('beside changes through the routes and a second run keeps one current row per block', async () => {
    const { channelId, rootId, ids } = await oldThread(45);
    let later = '';
    fake.whileOpen = async ({ body }) => {
      // The first call that takes the thread, of either run.
      if (!body.input.join().includes(textOf(1))) return;
      fake.whileOpen = undefined;
      const edited = await patchReply(app(), channelId, rootId, ids[0]!, 'edited', 1);
      expect(edited.status).toBe(200);
      expect((await deleteReply(app(), channelId, rootId, ids[21]!)).status).toBe(200);
      later = await reply(channelId, rootId, 'later');
    };

    const both = await Promise.all([
      job({ channelId }, 'reindex-channel'),
      job({ channelId }, 'reindex-channel'),
    ]);

    expect(both.map(({ outcome }) => outcome)).toEqual(['DONE', 'DONE']);
    expect(later).not.toBe('');
    const rows = await threadRows(rootId);
    const content = rows.map((row) => row.content).join('\n');
    expect(content).not.toContain(textOf(1));
    expect(content).not.toContain(textOf(22));
    // Whatever these two did not see has a job of its own.
    for (const event of await events()) await job(event);
    expect((await threadRows(rootId)).map(({ windowSeq }) => windowSeq)).toEqual([1n, 21n, 41n]);
    expect(await repliesIn(rootId)).toEqual([...ids.filter((id) => id !== ids[21]), later]);
    expect((await reindex()).sent).toEqual([]);
  });

  it('leaves no row of a channel that is deleted while its thread is at the provider', async () => {
    const { channelId, rootId } = await oldThread(2);
    let calls = 0;
    fake.whileOpen = async () => {
      calls += 1;
      if (calls !== 2) return;
      await stand.prisma.message.deleteMany({ where: { parentId: rootId } });
      await stand.prisma.message.deleteMany({ where: { channelId } });
      await stand.prisma.channel.delete({ where: { id: channelId } });
    };

    expect((await reindex()).result).toMatchObject({ outcome: 'SKIPPED', threads: 0 });
    expect(calls).toBe(2);
    expect(await chunks()).toEqual([]);
  });

  it('indexes the threads of a private channel, and none of a direct or group conversation', async () => {
    const closed = await privateChannel(f);
    const { rootId, ids } = await oldThread(1, { channelId: closed });
    expect((await reindex(closed)).result).toMatchObject({ outcome: 'DONE', threads: 1 });
    expect(await repliesIn(rootId)).toEqual(ids);

    for (const [n, type] of (['DM', 'GROUP'] as const).entries()) {
      const channelId = await conversation(f, type, [await member(f)]);
      const direct = await oldThread(1, { channelId, first: 3000 + n });
      const { result, sent } = await reindex(channelId);
      expect(result).toMatchObject({ outcome: 'SKIPPED' });
      expect(sent).toEqual([]);
      expect(await threadRows(direct.rootId)).toEqual([]);
    }
  });
});

describe('the search', () => {
  const search = async (userId: string) =>
    (await searchHits(userId)).map(({ sourceType, sourceId }) => ({ sourceType, sourceId }));

  it('finds a thread of a private channel for its members only', async () => {
    const [insider, outsider] = [await member(f), await member(f)];
    const channelId = await privateChannel(f, [insider]);
    const { rootId } = await indexed(1, channelId);

    expect(await search(insider)).toEqual([{ sourceType: 'THREAD', sourceId: rootId }]);
    expect(await search(outsider)).toEqual([]);

    await stand.prisma.channelMember.deleteMany({ where: { channelId, userId: insider } });
    expect(await search(insider)).toEqual([]);
  });

  it('follows a channel that becomes private, and still finds one that is archived', async () => {
    const reader = await member(f);
    const { channelId, rootId } = await indexed(1);
    const found = [{ sourceType: 'THREAD', sourceId: rootId }];
    const where = { id: channelId };

    await stand.prisma.channel.update({ where, data: { archivedAt: new Date() } });
    expect(await search(reader)).toEqual(found);
    await stand.prisma.channel.update({ where, data: { type: 'PRIVATE' } });
    // Set in the table, so the reader is no member of what is private now.
    expect(await search(reader)).toEqual([]);
  });
});

describe('a change and the indexer at once', () => {
  it('stores no vector of a text changed while the provider worked', async () => {
    const { channelId, rootId, ids } = await indexed(3);
    await reply(channelId, rootId, 'one more');
    fake.whileOpen = async () => {
      fake.whileOpen = undefined;
      const edited = await patchReply(app(), channelId, rootId, ids[0]!, 'edited', 1);
      expect(edited.status).toBe(200);
      expect((await deleteReply(app(), channelId, rootId, ids[1]!)).status).toBe(200);
    };

    const { result, sent } = await rebuild();

    expect(result).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, stale: 1 } });
    expect(sent).toHaveLength(2);
    const [row, ...more] = await chunks();
    expect(more).toEqual([]);
    expect(row?.content).toBe(sent[1]);
    expect(row?.content).toContain('\nedited\n');
    expect(row?.content).not.toContain(textOf(1));
    expect(row?.messageIds).not.toContain(ids[1]);
    // The changes have jobs of their own, which find the work done.
    expect(await events()).toHaveLength(2);
    expect((await rebuild()).sent).toEqual([]);
  });

  it(
    'waits for a deletion that is not committed yet',
    async () => {
      const { channelId, rootId, ids } = await indexed(2);
      await stand.prisma.aiChunk.deleteMany();
      const source = threadSource(channelId, rootId);
      const repository = new AiChunkRepository(prisma());
      const [chunk] = (await repository.currentChunks(source, [1n], 'm'))!;
      const embedded = [{ chunk: chunk!, vector: fakeEmbedding('a') }];

      const { pending } = await stand.prisma.$transaction(
        async (tx) => {
          // As every deletion of a reply does.
          await tx.$queryRaw`
            SELECT id FROM channels WHERE id = ${channelId}::uuid FOR NO KEY UPDATE`;
          await tx.message.update({
            where: { id: ids[0]! },
            data: { body: '', bodyText: '', deletedAt: new Date() },
          });
          const pid = await backendPid(tx);
          const pending = repository.writeSource(source, 'm', [1n], embedded);
          pending.catch(() => undefined);
          await someoneWaitsFor(pid);
          return { pending };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect(await pending).toEqual({ written: 0, stale: 1, deleted: 0 });
      expect(await chunks()).toEqual([]);
    },
    caseTimeout(1),
  );
});
