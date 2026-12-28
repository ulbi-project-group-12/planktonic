// UL-389: a deleted message leaves the AI search index in the transaction that deletes it, whatever
// the worker does; an edit and a deletion queue their windows. Real Postgres and Redis, a fake
// embeddings server. No worker runs here: a job runs only where a test calls `rebuild`.
import { randomUUIDv7 } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { ChannelWindowsHandler } from '../../src/modules/ai/index/channel-windows.handler.js';
import { buildChannelChunks } from '../../src/modules/ai/index/channel-windows.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { MessagesRepository } from '../../src/modules/messages/messages.repository.js';
import { FakeEmbeddings, fakeEmbedding } from '../fixtures/fake-embeddings.js';
import {
  createChannel,
  deleteMessage,
  deleteReply,
  patchMessage,
  patchReply,
  postMessage,
  postReply,
} from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const fake = new FakeEmbeddings();
const MODEL = 'fake-embed';
const SECRET = 'int-message-text-ul389-6c02';
/** The text of the nth message; the full stop keeps 1 from matching 15. */
const textOf = (n: number) => `${SECRET} ${String(n)}.`;
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;

let gate: ProviderGate;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  // A window no real minute boundary can cross.
  const url = app().get(ConfigService).getOrThrow<string>('REDIS_URL');
  gate = new ProviderGate(url, settingsStub(), { windowMs: 10_000_000_000_000 });
});
afterEach(() => {
  gate.onApplicationShutdown();
});

/** One job from start to end, without BullMQ. */
function job(
  name: string,
  data: Record<string, string>,
  { configured = true, enabled = true } = {},
): Promise<AiIndexResult> {
  const embedder = new AiEmbedder(
    configured
      ? {
          baseURL: fake.baseUrl,
          apiKey: 'int-test-key',
          model: MODEL,
          batchSize: 10,
          limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 1 },
        }
      : null,
    gate,
  );
  const repository = new AiChunkRepository(prisma());
  const processor = new AiIndexProcessor(
    [
      new ChannelIndexHandler(repository, embedder),
      new ChannelWindowsHandler(repository, embedder),
    ],
    embedder,
    settingsStub({ 'ai.enabled': enabled }),
    new MetricsService(),
  );
  const fakeJob = { name, data, updateData: () => Promise.resolve() };
  return processor.process(fakeJob as unknown as Job<Record<string, string>>);
}
const index = (channelId: string) => job('reindex-channel', { channelId });

/** Runs the job of the only event waiting; returns its result and the texts it sent. */
async function rebuild() {
  const [event, ...others] = await events();
  expect(others).toEqual([]);
  fake.reset();
  const result = await job('reindex-windows', event!.payload as Record<string, string>);
  return { result, sent: fake.inputs.flat() };
}

const events = () => stand.prisma.outbox.findMany({ where: { type: 'ai.index.windows' } });
const chunks = () =>
  stand.prisma.aiChunk.findMany({ orderBy: [{ windowSeq: 'asc' }, { part: 'asc' }] });

async function post(channelId: string, body: string, userId?: string): Promise<string> {
  const response = await postMessage(app(), channelId, body, undefined, userId);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** A channel with `count` messages, all of them in the index, and no event. */
async function indexed(count: number): Promise<{ channelId: string; ids: string[] }> {
  const channelId = await createChannel(stand.prisma);
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) ids.push(await post(channelId, textOf(n)));
  await index(channelId);
  for (const [at, id] of ids.entries()) await expectIndexed(id, textOf(at + 1));
  // Those of the sends (UL-388, ai-index-queue.int-spec.ts).
  await stand.prisma.outbox.deleteMany();
  return { channelId, ids };
}

async function rowsWith(messageId: string, text: string) {
  const rows = await chunks();
  return rows.filter(
    ({ messageIds, content }) => messageIds.includes(messageId) || content.includes(text),
  );
}
async function expectIndexed(messageId: string, text: string) {
  expect(await rowsWith(messageId, text)).not.toEqual([]);
}

async function member(channelId: string): Promise<string> {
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

/** A row of another source, as a later ticket will write them. */
async function insertThreadChunk(channelId: string, rootId: string, messageId: string) {
  const { workspaceId } = await stand.prisma.channel.findUniqueOrThrow({
    where: { id: channelId },
  });
  await stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (source_type, source_id, workspace_id, channel_id, message_ids, content,
                           content_hash, model, source_updated_at, embedding)
    VALUES ('THREAD', ${rootId}::uuid, ${workspaceId}::uuid, ${channelId}::uuid,
            ARRAY[${rootId}::uuid, ${messageId}::uuid], 'thread', 'hash', ${MODEL}, now(),
            ${`[${fakeEmbedding('a').join(',')}]`}::vector)`;
}

describe('deleting a message', () => {
  it('leaves no row with its id or text when it returns, with no worker running', async () => {
    const { channelId, ids } = await indexed(25);
    fake.reset();

    expect((await deleteMessage(app(), channelId, ids[14]!)).status).toBe(200);

    // It was in windows 1 and 11, which are all there is.
    expect(await chunks()).toEqual([]);
    expect(fake.requests).toHaveLength(0);
    expect(await events()).toMatchObject([{ payload: { channelId, seq: '15' } }]);
    expect(JSON.stringify((await events())[0]?.payload)).not.toContain(SECRET);
  });

  it('has its windows built again without it, once', async () => {
    const { channelId, ids } = await indexed(25);
    await deleteMessage(app(), channelId, ids[14]!);

    const { result, sent } = await rebuild();

    expect(result).toMatchObject({ outcome: 'DONE', counts: { windows: 2, embedded: 2 } });
    expect(sent).toHaveLength(2);
    expect(sent.join()).not.toContain(textOf(15));
    expect((await chunks()).map(({ windowSeq, messageIds }) => [windowSeq, messageIds])).toEqual([
      [1n, ids.slice(0, 20).filter((id) => id !== ids[14])],
      [11n, ids.slice(10, 25).filter((id) => id !== ids[14])],
    ]);
    expect((await rebuild()).sent).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('touches only the window of a message that is in one', async () => {
    const { channelId, ids } = await indexed(25);
    const [, second] = await chunks();

    await deleteMessage(app(), channelId, ids[4]!);

    expect(await chunks()).toEqual([second]);
    expect((await rebuild()).sent).toHaveLength(1);
    expect((await chunks()).map(({ windowSeq }) => windowSeq)).toEqual([1n, 11n]);
  });

  it('leaves a window without messages empty', async () => {
    const { channelId, ids } = await indexed(1);
    await deleteMessage(app(), channelId, ids[0]!);

    expect((await rebuild()).sent).toEqual([]);
    expect(await chunks()).toEqual([]);
  });

  it('removes the rows when a moderator deletes, and nothing when a member may not', async () => {
    const { channelId, ids } = await indexed(2);
    const other = await member(channelId);
    const before = await chunks();

    expect((await deleteMessage(app(), channelId, ids[0]!, other)).status).toBe(403);
    await stand.prisma.projectMember.deleteMany({ where: { userId: other } });
    expect((await deleteMessage(app(), channelId, ids[0]!, other)).status).toBe(404);
    expect(await chunks()).toEqual(before);
    expect(await events()).toEqual([]);

    await stand.prisma.message.updateMany({ where: { channelId }, data: { authorId: other } });
    await stand.prisma.workspaceMember.updateMany({
      where: { userId: DEFAULT_AUTHOR_ID },
      data: { role: 'ADMIN' },
    });
    expect((await deleteMessage(app(), channelId, ids[0]!)).status).toBe(200);
    expect(await chunks()).toEqual([]);
    expect(await events()).toHaveLength(1);
  });

  it('writes no second event when it is repeated', async () => {
    const { channelId, ids } = await indexed(2);

    const statuses = [
      (await deleteMessage(app(), channelId, ids[0]!)).status,
      (await deleteMessage(app(), channelId, ids[0]!)).status,
    ];
    expect(statuses).toEqual([200, 200]);

    expect(await events()).toHaveLength(1);
  });

  it('keeps the rows and the message when its transaction rolls back', async () => {
    const { channelId, ids } = await indexed(2);
    const before = await chunks();
    const failing = { add: () => Promise.reject(new Error('no outbox')) };
    const repository = new MessagesRepository(prisma(), failing as unknown as OutboxService);
    const yes = () => true;

    await expect(
      repository.delete(channelId, ids[0]!, DEFAULT_AUTHOR_ID, {
        canRead: yes,
        canDelete: yes,
        canModerate: yes,
      }),
    ).rejects.toThrow('no outbox');

    expect(await chunks()).toEqual(before);
    expect(await stand.prisma.message.findUnique({ where: { id: ids[0]! } })).toMatchObject({
      body: textOf(1),
      deletedAt: null,
    });
  });

  it('works without a provider: the rows go, the job ends', async () => {
    const { channelId, ids } = await indexed(2);

    await deleteMessage(app(), channelId, ids[0]!);

    expect(await chunks()).toEqual([]);
    const [event] = await events();
    const data = event!.payload as Record<string, string>;
    expect(await job('reindex-windows', data, { configured: false })).toEqual({
      outcome: 'DISABLED',
    });
  });

  it('works in a channel that was never indexed', async () => {
    const channelId = await createChannel(stand.prisma);
    const id = await post(channelId, textOf(1));

    expect((await deleteMessage(app(), channelId, id)).status).toBe(200);
  });

  it('of a reply removes any row that names it and leaves the windows alone', async () => {
    const { channelId, ids } = await indexed(2);
    const before = await chunks();
    const response = await postReply(app(), channelId, ids[0]!, 'a reply');
    const reply = (await response.json()) as { id: string };
    await insertThreadChunk(channelId, ids[0]!, reply.id);
    expect(await chunks()).toHaveLength(2);

    expect((await deleteReply(app(), channelId, ids[0]!, reply.id)).status).toBe(200);

    expect(await chunks()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('of a direct message queues nothing', async () => {
    const other = await createChannel(stand.prisma);
    const peer = await member(other);
    const { workspaceId } = await stand.prisma.channel.findUniqueOrThrow({ where: { id: other } });
    const direct = await stand.prisma.channel.create({
      data: {
        type: 'DM',
        workspaceId,
        createdById: DEFAULT_AUTHOR_ID,
        dmKey: `${workspaceId}:${[DEFAULT_AUTHOR_ID, peer].sort().join(':')}`,
        members: {
          create: [DEFAULT_AUTHOR_ID, peer].map((userId) => ({ userId, role: 'MEMBER' })),
        },
      },
    });
    const id = await post(direct.id, textOf(1));

    expect((await patchMessage(app(), direct.id, id, 'edited', 1)).status).toBe(200);
    expect((await deleteMessage(app(), direct.id, id)).status).toBe(200);

    expect(await events()).toEqual([]);
  });
});

describe('editing a message', () => {
  it('takes the rows of the old text at once and has the one window built again', async () => {
    const { channelId, ids } = await indexed(25);
    const before = await chunks();

    expect((await patchMessage(app(), channelId, ids[4]!, 'edited', 1)).status).toBe(200);

    expect(await rowsWith(ids[4]!, textOf(5))).toEqual([]);
    expect(await chunks()).toEqual([before[1]]);
    expect(await events()).toMatchObject([{ payload: { channelId, seq: '5' } }]);
    expect((await rebuild()).sent).toEqual([expect.stringContaining('\nedited\n')]);
    expect((await chunks())[1]).toEqual(before[1]);
  });

  it('leaves no row with the old text while AI is off', async () => {
    const { channelId, ids } = await indexed(2);

    expect((await patchMessage(app(), channelId, ids[0]!, 'removed', 1)).status).toBe(200);
    expect(await rowsWith(ids[0]!, textOf(1))).toEqual([]);

    const [event] = await events();
    const data = event!.payload as Record<string, string>;
    expect(await job('reindex-windows', data, { enabled: false })).toEqual({ outcome: 'DISABLED' });
    expect(await rowsWith(ids[0]!, textOf(1))).toEqual([]);
  });

  it('removes a row that names an edited reply', async () => {
    const { channelId, ids } = await indexed(1);
    const before = await chunks();
    const response = await postReply(app(), channelId, ids[0]!, 'a reply');
    const reply = (await response.json()) as { id: string };
    await insertThreadChunk(channelId, ids[0]!, reply.id);

    const edited = await patchReply(app(), channelId, ids[0]!, reply.id, 'edited', 1);
    expect(edited.status).toBe(200);

    expect(await chunks()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('sends nothing when the text is the same', async () => {
    const { channelId, ids } = await indexed(2);
    const before = await chunks();

    expect((await patchMessage(app(), channelId, ids[0]!, textOf(1), 1)).status).toBe(200);

    expect(await chunks()).toEqual(before);
    expect((await rebuild()).sent).toEqual([]);
  });

  it('writes no event when the version is old', async () => {
    const { channelId, ids } = await indexed(2);

    expect((await patchMessage(app(), channelId, ids[0]!, 'edited', 7)).status).toBe(409);

    expect(await events()).toEqual([]);
  });
});

describe('a forwarded message', () => {
  /** Makes a message a copy of one from another channel of the workspace, as forwarding stores it. */
  async function forwardedFrom(type: 'PRIVATE' | 'DM', channelId: string, messageId: string) {
    const { workspaceId, projectId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
    });
    const source = await stand.prisma.channel.create({
      data: {
        type,
        name: type === 'DM' ? null : 'source',
        workspaceId,
        projectId: type === 'DM' ? null : projectId,
        createdById: DEFAULT_AUTHOR_ID,
      },
    });
    await stand.prisma.message.update({
      where: { id: messageId },
      data: { forwardedBody: `words of ${type}`, forwardedChannelId: source.id },
    });
    return source.id;
  }

  it('is built again without the text of a direct conversation, and leaves when deleted', async () => {
    const { channelId, ids } = await indexed(3);
    await forwardedFrom('DM', channelId, ids[0]!);
    await forwardedFrom('PRIVATE', channelId, ids[1]!);
    expect((await patchMessage(app(), channelId, ids[0]!, 'new note', 1)).status).toBe(200);

    const { sent } = await rebuild();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('\nnew note\n');
    expect(sent[0]).toContain('words of PRIVATE');
    expect(sent[0]).not.toContain('words of DM');
    expect((await chunks()).map(({ content }) => content)).toEqual(sent);

    expect((await deleteMessage(app(), channelId, ids[1]!)).status).toBe(200);
    expect(await rowsWith(ids[1]!, 'words of PRIVATE')).toEqual([]);
  });

  it('keeps its row when its source channel goes, until its window is built again', async () => {
    const { channelId, ids } = await indexed(3);
    const source = await forwardedFrom('PRIVATE', channelId, ids[0]!);
    await index(channelId);
    await stand.prisma.channel.delete({ where: { id: source } });

    await expectIndexed(ids[0]!, 'words of PRIVATE');
    expect(await events()).toEqual([]);

    expect((await patchMessage(app(), channelId, ids[2]!, 'edited', 1)).status).toBe(200);
    const { sent } = await rebuild();
    expect(sent).toEqual([expect.not.stringContaining('words of PRIVATE')]);
    expect((await chunks()).map(({ content }) => content)).toEqual(sent);
  });
});

describe('a deletion and the indexer at once', () => {
  it('stores no vector of a message deleted while the provider worked', async () => {
    const { channelId, ids } = await indexed(2);
    await patchMessage(app(), channelId, ids[1]!, 'edited', 1);
    const [edit] = await events();
    fake.reset();
    fake.whileOpen = async () => {
      fake.whileOpen = undefined;
      expect((await deleteMessage(app(), channelId, ids[0]!)).status).toBe(200);
    };

    const data = edit!.payload as Record<string, string>;
    expect(await job('reindex-windows', data)).toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 1, stale: 1 },
    });

    const [first, second, ...more] = fake.inputs.flat();
    expect(first).toContain(textOf(1));
    expect(second).not.toContain(textOf(1));
    expect(more).toEqual([]);
    expect((await chunks()).map(({ messageIds }) => messageIds)).toEqual([[ids[1]]]);
  });

  it('ends with one current row per window when both jobs run at once', async () => {
    const { channelId, ids } = await indexed(25);
    await patchMessage(app(), channelId, ids[14]!, 'edited', 1);
    const [edit] = await events();

    await Promise.all([
      index(channelId),
      job('reindex-windows', edit!.payload as Record<string, string>),
    ]);

    const rows = await chunks();
    expect(rows.map(({ windowSeq }) => windowSeq)).toEqual([1n, 11n]);
    for (const { content } of rows) expect(content).toContain('\nedited\n');
    fake.reset();
    await index(channelId);
    expect(fake.requests).toHaveLength(0);
  });

  it(
    'waits for a write that is not committed yet and removes its row',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const id = await post(channelId, textOf(1));
      const reader = new AiChunkRepository(prisma());
      const { name } = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
      const messages = await reader.readMessages(channelId, [1n]);
      const [chunk] = buildChannelChunks(name!, [1n], messages, MODEL);
      const written = Promise.withResolvers<number>();
      const commit = Promise.withResolvers<undefined>();
      // The real write, held open after its last statement.
      const held = {
        $transaction: (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          stand.prisma.$transaction(
            async (tx) => {
              const result = await run(tx);
              const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`
                SELECT pg_backend_pid() AS pid`;
              written.resolve(pid);
              await commit.promise;
              return result;
            },
            { timeout: LOCK_HOLD_TIMEOUT_MS },
          ),
      };

      const write = new AiChunkRepository(held as unknown as PrismaService).write(
        channelId,
        MODEL,
        [1n],
        [{ chunk: chunk!, vector: fakeEmbedding('a') }],
      );
      write.catch(written.reject);
      const pid = await written.promise;
      const deletion = deleteMessage(app(), channelId, id);
      deletion.catch(() => undefined);
      try {
        await waitFor(async () => {
          const waiting = await stand.prisma.$queryRaw<{ pid: number }[]>`
            SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          expect(waiting).toHaveLength(1);
        });
      } finally {
        commit.resolve(undefined);
      }

      expect(await write).toEqual({ written: 1, stale: 0, deleted: 0 });
      expect((await deletion).status).toBe(200);
      expect(await chunks()).toEqual([]);
    },
    caseTimeout(1),
  );
});
