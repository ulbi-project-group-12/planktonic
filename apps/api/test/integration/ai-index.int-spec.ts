// UL-387: the `ai.index` job and its command on real Postgres, Redis and BullMQ, with a fake
// embeddings server. A second run calls the model for nothing, a vector whose text changed while it
// was made is never stored, and message text stays out of the outbox and the audit journal.
import { randomUUIDv7 } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { type Job, Queue, Worker } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiIndexCommandService } from '../../src/cli/ai-index/ai-index-command.service.js';
import { CliModule } from '../../src/cli/cli.module.js';
import { EXIT, runAiCommand } from '../../src/cli/run-cli.js';
import { AI_CHUNK_DIM } from '../../src/core/config/worker-env.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder, storedModelName } from '../../src/modules/ai/ai-embedder.js';
import { AI_PRIORITY } from '../../src/modules/ai/ai-priority.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { buildChannelChunks } from '../../src/modules/ai/index/channel-windows.js';
import { AI_EMBED_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FakeEmbeddings, fakeEmbedding } from '../fixtures/fake-embeddings.js';
import {
  authorization,
  createChannel,
  deleteMessage,
  patchMessage,
  postMessage,
  postReply,
} from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const fake = new FakeEmbeddings();
const MODEL = 'fake-embed';
const SECRET = 'int-message-text-ul387-3f7a';
const app = () => stand.apps[0]!;

let cli: INestApplicationContext | undefined;
let gate: ProviderGate;
let rpm: number;
const cleanups: (() => unknown)[] = [];

beforeAll(async () => {
  await fake.start();
  cli = await NestFactory.createApplicationContext(CliModule, { logger: false });
});
afterAll(async () => {
  await cli?.close();
  await fake.stop();
});
beforeEach(() => {
  fake.reset();
  rpm = 100;
  // A window no real minute boundary can cross.
  gate = new ProviderGate(redisUrl(), settingsStub(), { windowMs: 10_000_000_000_000 });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  gate.onApplicationShutdown();
});

function redisUrl(): string {
  return app().get(ConfigService).getOrThrow<string>('REDIS_URL');
}
const repository = () => new AiChunkRepository(stand.prisma as unknown as PrismaService);

function processor(batchSize = 10): AiIndexProcessor {
  const embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'int-test-key',
      model: MODEL,
      batchSize,
      limits: { rpm, rpd: 1_000_000, backgroundShare: 1 },
    },
    gate,
  );
  return new AiIndexProcessor(
    [new ChannelIndexHandler(repository(), embedder)],
    embedder,
    settingsStub(),
    new MetricsService(),
  );
}

/** One job from start to end, without BullMQ. */
function index(channelId: string): Promise<AiIndexResult> {
  const job = { name: 'reindex-channel', data: { channelId }, updateData: () => Promise.resolve() };
  return processor().process(job as unknown as Job<Record<string, string>>);
}

/** Runs a job and returns the texts it sent. */
async function sentBy(channelId: string): Promise<string[]> {
  fake.reset();
  await index(channelId);
  return fake.inputs.flat();
}

async function channelWith(count: number): Promise<{ channelId: string; ids: string[] }> {
  const channelId = await createChannel(stand.prisma);
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) ids.push(await post(channelId, `${SECRET} ${String(n)}`));
  return { channelId, ids };
}

async function post(channelId: string, body: string): Promise<string> {
  const response = await postMessage(app(), channelId, body);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

const chunks = () =>
  stand.prisma.aiChunk.findMany({ orderBy: [{ windowSeq: 'asc' }, { part: 'asc' }] });

describe('indexing a channel', () => {
  it('stores each window with its scope, messages, hash, model and vector', async () => {
    const { channelId, ids } = await channelWith(25);
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });

    expect(await index(channelId)).toMatchObject({ outcome: 'DONE', counts: { embedded: 2 } });

    const rows = await chunks();
    expect(rows.map(({ windowSeq, messageIds }) => [windowSeq, messageIds])).toEqual([
      [1n, ids.slice(0, 20)],
      [11n, ids.slice(10, 25)],
    ]);
    const vectors = await stand.prisma.$queryRaw<{ embedding: string }[]>`
      SELECT embedding::text AS embedding FROM ai_chunks ORDER BY window_seq`;
    rows.forEach((row, at) => {
      expect(row).toMatchObject({
        sourceType: 'CHANNEL_WINDOW',
        sourceId: channelId,
        channelId,
        projectId: channel.projectId,
        workspaceId: channel.workspaceId,
        model: storedModelName({ model: MODEL, baseURL: fake.baseUrl }),
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      });
      expect(row.content).toMatch(
        new RegExp(`^#${channel.name!}\ntest-user · \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\n${SECRET}`),
      );
      const vector = JSON.parse(vectors[at]!.embedding) as number[];
      expect(vector).toHaveLength(AI_CHUNK_DIM);
      expect(vector).toEqual(fakeEmbedding(row.content).map(Math.fround));
    });
    expect(fake.requests).toHaveLength(1);
  });

  it('calls the model only for windows whose text changed', async () => {
    const { channelId, ids } = await channelWith(25);
    await index(channelId);

    expect(await sentBy(channelId)).toEqual([]);

    await postReply(app(), channelId, ids[0]!, 'a reply');
    expect(await sentBy(channelId)).toEqual([]);

    await post(channelId, 'one more');
    expect(await sentBy(channelId)).toHaveLength(1);

    expect((await patchMessage(app(), channelId, ids[4]!, 'edited', 1)).ok).toBe(true);
    expect(await sentBy(channelId)).toEqual([expect.stringContaining('\nedited\n')]);

    expect((await deleteMessage(app(), channelId, ids[14]!)).ok).toBe(true);
    expect(await sentBy(channelId)).toHaveLength(2);
    expect((await chunks()).flatMap(({ messageIds }) => messageIds)).not.toContain(ids[14]);
    expect(await sentBy(channelId)).toEqual([]);
  });

  it('deletes the row of a window without text and sends nothing', async () => {
    const { channelId, ids } = await channelWith(2);
    await index(channelId);
    // Not through the route: that removes the row itself (UL-389).
    await stand.prisma.message.updateMany({
      where: { id: { in: ids } },
      data: { body: '', bodyText: '', deletedAt: new Date() },
    });

    expect(await sentBy(channelId)).toEqual([]);
    expect(await chunks()).toEqual([]);
  });

  it.each([
    ['a standup posted', 'STANDUP'],
    ['is posted about a pull request (UL-330)', 'GITHUB'],
  ] as const)('leaves out what %s', async (_, kind) => {
    const { channelId, ids } = await channelWith(2);
    await stand.prisma.message.update({ where: { id: ids[0]! }, data: { kind } });

    await index(channelId);

    expect((await chunks())[0]?.messageIds).toEqual([ids[1]]);
  });

  it('indexes a private channel, and no direct or group conversation', async () => {
    const { channelId } = await channelWith(1);
    for (const type of ['DM', 'GROUP'] as const) {
      await stand.prisma.channel.update({ where: { id: channelId }, data: { type } });
      expect(await index(channelId)).toMatchObject({ outcome: 'SKIPPED' });
    }
    expect(fake.requests).toHaveLength(0);

    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    expect(await index(channelId)).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
  });

  it('gives one row per window to two workers at once', async () => {
    const { channelId } = await channelWith(35);

    await Promise.all([index(channelId), index(channelId)]);

    expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([1n, 11n, 21n]);
    expect(await sentBy(channelId)).toEqual([]);
  });
});

describe('text forwarded to an indexed channel', () => {
  /** A PRIVATE target, and a source per name in the same workspace that the author reads. */
  async function arrange<T extends string>(names: readonly T[]) {
    const channelId = await createChannel(stand.prisma);
    const { workspaceId, projectId } = await stand.prisma.channel.update({
      where: { id: channelId },
      data: {
        type: 'PRIVATE',
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      },
    });
    const sources = {} as Record<T, { channelId: string; messageId: string }>;
    for (const name of names) {
      const source = await stand.prisma.channel.create({
        data: {
          type: 'PRIVATE',
          name,
          workspaceId,
          projectId,
          createdById: DEFAULT_AUTHOR_ID,
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
        },
      });
      const messageId = await post(source.id, `words of ${name}`);
      const response = await fetch(
        `${await app().getUrl()}/api/channels/${source.id}/messages/${messageId}/forward`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: await authorization(app()),
          },
          body: JSON.stringify({
            targetChannelId: channelId,
            clientMsgId: randomUUIDv7(),
            note: `note on ${name}`,
          }),
        },
      );
      expect(response.status).toBe(201);
      sources[name] = { channelId: source.id, messageId };
    }
    return { channelId, sources };
  }

  it('is sent and stored only when its source is a channel that may be indexed', async () => {
    const names = ['public', 'private', 'direct', 'group', 'deleted-message', 'foreign'] as const;
    const { channelId, sources } = await arrange(names);
    // The type counts when the index is built, so it is enough to change it here.
    for (const [name, type] of [
      ['public', 'PUBLIC'],
      ['direct', 'DM'],
      ['group', 'GROUP'],
    ] as const) {
      await stand.prisma.channel.update({
        where: { id: sources[name].channelId },
        data: { type },
      });
    }
    const original = sources['deleted-message'];
    expect((await deleteMessage(app(), original.channelId, original.messageId)).ok).toBe(true);
    // No route makes this one: a channel of another workspace.
    await stand.prisma.message.updateMany({
      where: { channelId, forwardedChannelId: sources.foreign.channelId },
      data: { forwardedChannelId: await createChannel(stand.prisma) },
    });

    expect(await index(channelId)).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    const [row] = await chunks();
    for (const text of [row!.content, fake.inputs.flat().join()]) {
      for (const name of names) expect(text).toContain(`note on ${name}`);
      for (const name of ['public', 'private', 'deleted-message'])
        expect(text).toContain(`words of ${name}`);
      for (const name of ['direct', 'group', 'foreign'])
        expect(text).not.toContain(`words of ${name}`);
    }
    expect(await sentBy(channelId)).toEqual([]);
  });

  it('goes from the index with the next run once its source channel is deleted', async () => {
    const { channelId, sources } = await arrange(['private']);
    await index(channelId);
    expect((await chunks())[0]?.content).toContain('words of private');

    // The product does not delete a channel yet; its messages do not go with it by themselves.
    await stand.prisma.message.deleteMany({ where: { channelId: sources.private.channelId } });
    await stand.prisma.channel.delete({ where: { id: sources.private.channelId } });

    expect(await sentBy(channelId)).toEqual([expect.stringMatching(/\nnote on private$/)]);
    expect((await chunks()).map(({ content }) => content)).toEqual([
      expect.not.stringContaining('words of private'),
    ]);
  });
});

describe('a vector whose text changed meanwhile', () => {
  it('is dropped after an edit and after a deletion', async () => {
    const { channelId, ids } = await channelWith(31);
    fake.whileOpen = async () => {
      fake.whileOpen = undefined;
      expect((await patchMessage(app(), channelId, ids[0]!, 'newer', 1)).ok).toBe(true);
      expect((await deleteMessage(app(), channelId, ids[30]!)).ok).toBe(true);
    };

    // Message 1 is in the first window only, message 31 in the last one.
    expect(await index(channelId)).toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 3, stale: 2 },
    });

    expect(fake.inputs.map((inputs) => inputs.length)).toEqual([3, 2]);
    const rows = await chunks();
    expect(rows.map(({ windowSeq }) => windowSeq)).toEqual([1n, 11n, 21n]);
    expect(rows[0]?.content).toContain('\nnewer\n');
    expect(rows.flatMap(({ messageIds }) => messageIds)).not.toContain(ids[30]);
    expect(await sentBy(channelId)).toEqual([]);
  });

  it('is not made at all when the message is deleted while the call waits for its slot', async () => {
    const { channelId, ids } = await channelWith(2);
    const acquire = gate.acquire.bind(gate);
    vi.spyOn(gate, 'acquire').mockImplementationOnce(async (...args) => {
      const slot = await acquire(...args);
      expect((await deleteMessage(app(), channelId, ids[0]!)).ok).toBe(true);
      return slot;
    });

    expect(await index(channelId)).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(fake.inputs.flat()).toEqual([expect.not.stringContaining(`${SECRET} 1\n`)]);
    expect((await chunks()).map(({ messageIds }) => messageIds)).toEqual([[ids[1]]]);
  });

  it.each([
    ['an edit', { bodyText: 'newer', version: 2 }],
    ['a deletion', { body: '', bodyText: '', deletedAt: new Date() }],
  ])(
    'waits for %s that is not committed yet',
    async (_name, change) => {
      const { channelId, ids } = await channelWith(2);
      const { name } = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
      const messages = await repository().readMessages(channelId, [1n]);
      const [chunk] = buildChannelChunks(name!, [1n], messages, MODEL);
      const embedded = [{ chunk: chunk!, vector: fakeEmbedding('a') }];

      const write = await stand.prisma.$transaction(
        async (tx) => {
          // As every edit and deletion does.
          await tx.$queryRaw`SELECT id FROM channels WHERE id = ${channelId}::uuid FOR UPDATE`;
          await tx.message.update({ where: { id: ids[0]! }, data: change });
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          const pending = repository().write(channelId, MODEL, [1n], embedded);
          pending.catch(() => undefined);
          await waitFor(async () => {
            const waiting = await stand.prisma.$queryRaw<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
            expect(waiting).toHaveLength(1);
          });
          return { pending };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect(await write.pending).toEqual({ written: 0, stale: 1, deleted: 0 });
      expect(await chunks()).toEqual([]);
    },
    caseTimeout(1),
  );
});

describe('the clean-up after a refusal', () => {
  it(
    'leaves a row that another job replaced after it was read',
    async () => {
      const { channelId, ids } = await channelWith(2);
      await index(channelId);
      // Not through the route: that removes the old row (UL-389).
      await stand.prisma.message.update({ where: { id: ids[0]! }, data: { bodyText: 'newer' } });
      const { name } = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
      const messages = await repository().readMessages(channelId, [1n]);
      const [chunk] = buildChannelChunks(name!, [1n], messages, MODEL);
      const [stored] = await chunks();

      const cleanUp = await stand.prisma.$transaction(
        async (tx) => {
          // The other job: it has replaced the row and has not committed yet.
          await tx.$queryRaw`SELECT id FROM channels WHERE id = ${channelId}::uuid FOR SHARE`;
          await tx.aiChunk.update({
            where: { id: stored!.id },
            data: { content: chunk!.content, contentHash: chunk!.contentHash },
          });
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          // Reads the old row, then its delete waits for the row.
          const pending = repository().write(channelId, MODEL, [1n], [], [chunk!]);
          pending.catch(() => undefined);
          await waitFor(async () => {
            const waiting = await stand.prisma.$queryRaw<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
            expect(waiting).toHaveLength(1);
          });
          return { pending };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect(await cleanUp.pending).toEqual({ written: 0, stale: 0, deleted: 0 });
      expect(await chunks()).toMatchObject([{ id: stored!.id, contentHash: chunk!.contentHash }]);
    },
    caseTimeout(1),
  );
});

describe('through the queue', () => {
  it(
    'waits for the gate without spending an attempt and then sends only the rest',
    async () => {
      const { channelId } = await channelWith(35);
      rpm = 1;
      const connection = { url: redisUrl() };
      const queue = new Queue(QUEUES.aiIndex, { connection });
      const running = processor(1);
      const worker = new Worker<Record<string, string>>(
        QUEUES.aiIndex,
        (job, token) => running.process(job, token),
        { connection },
      );
      cleanups.push(async () => {
        await worker.close();
        await queue.close();
      });

      const { id } = await queue.add(
        'reindex-channel',
        { channelId },
        { priority: AI_PRIORITY.BULK },
      );

      await expect.poll(() => queue.getDelayedCount(), WAIT).toBe(1);
      expect((await queue.getJob(id!))?.attemptsMade).toBe(0);
      expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([1n]);

      for (const sent of [2, 3]) {
        // Open the window: forget its counters and wake the job.
        await stand.redis.del([
          `ai:gate:${AI_EMBED_GATE_KEY}:m:0`,
          `ai:gate:${AI_EMBED_GATE_KEY}:m:0:bg`,
        ]);
        await (await queue.getJob(id!))!.promote();
        await expect.poll(() => fake.requests.length, WAIT).toBe(sent);
        if (sent === 2) await expect.poll(() => queue.getDelayedCount(), WAIT).toBe(1);
      }
      await expect.poll(() => queue.getCompletedCount(), WAIT).toBe(1);
      expect(new Set(fake.inputs.flat()).size).toBe(3);
      const job = await queue.getJob(id!);
      expect(job?.returnvalue).toMatchObject({ outcome: 'DONE' });
      expect(JSON.stringify(job?.asJSON())).not.toContain(SECRET);
    },
    caseTimeout(6),
  );
});

describe('ai reindex-channel', () => {
  const actor = { kind: 'cli', host: 'int-host', osUser: 'int-user' } as const;

  async function command(channelId: string) {
    const lines: string[] = [];
    const add = (line: string) => lines.push(line);
    const code = await runAiCommand(
      { kind: 'ai.reindex-channel', channelId, reason: 'UL-387' },
      cli!.get(AiIndexCommandService),
      actor,
      { out: add, err: add },
    );
    return { code, text: lines.join('\n') };
  }

  it('leaves a job in the outbox and a record in the journal, without any text', async () => {
    const { channelId } = await channelWith(1);
    await stand.prisma.outbox.deleteMany();

    expect((await command(channelId)).code).toBe(EXIT.ok);

    const events = await stand.prisma.outbox.findMany();
    expect(events).toMatchObject([{ type: 'ai.index.channel', payload: { channelId } }]);
    const records = await stand.prisma.auditLog.findMany();
    expect(records).toMatchObject([
      {
        actorKind: 'CLI',
        action: 'ai_index.reindex_channel',
        targetType: 'channel',
        targetId: channelId,
        reason: 'UL-387',
      },
    ]);
    const stored = JSON.stringify([events, records], (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    );
    expect(stored).not.toContain(SECRET);
  });

  it('refuses an unknown channel and a direct conversation, and writes nothing', async () => {
    const channelId = await createChannel(stand.prisma);
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { type: 'DM', name: null, projectId: null },
    });

    const direct = await command(channelId);
    const unknown = await command(DEFAULT_AUTHOR_ID);

    expect([direct.code, unknown.code]).toEqual([EXIT.failed, EXIT.failed]);
    expect(direct.text).toContain('ai_index.channel_not_indexed');
    expect(unknown.text).toContain('ai_index.channel_not_found');
    expect(await stand.prisma.outbox.count()).toBe(0);
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });
});
