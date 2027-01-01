// UL-387: the `ai.index` job from the queue to the rows, on a fake embeddings server and a small
// in-memory stand-in for the three tables. The locks and the SQL run in
// test/integration/ai-index.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddings, fakeEmbedding } from '../../../../test/fixtures/fake-embeddings.js';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AiEmbedder, storedModelName } from '../ai-embedder.js';
import { AiEmbedFailedError } from '../ai-errors.js';
import { AI_PRIORITY } from '../ai-priority.js';
import type { ProviderGate } from '../provider-gate.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import { type AiIndexResult, AiIndexUnsettledError } from './ai-index-job.js';
import { AiIndexProcessor } from './ai-index.processor.js';
import { ChannelIndexHandler } from './channel-index.handler.js';
import { AI_INDEX_MAX_REFUSED, AI_INDEX_SLICE_MS } from './source-indexer.js';
import { buildChannelChunks, windowEnd, windowSeqs } from './channel-windows.js';
import { ChannelWindowsHandler } from './channel-windows.handler.js';

const CHANNEL = '0198c1a2-0000-7000-8000-00000000000a';
// Unique and long, so a leak cannot hide behind a common word.
const SECRET = 'unit-message-text-ul387-9d41';
/** What the place of a job belongs to: the version of the text and the model. */
const basis = () => `1:${stored('bge-m3')}`;
const stored = (model: string) => storedModelName({ model, baseURL: fake.baseUrl });

interface Row {
  id: string;
  seq: bigint;
  bodyText: string;
  forwardedBody: string | null;
  forwardedChannelId: string | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  author: { name: string };
}
interface Chunk {
  id: string;
  windowSeq: bigint;
  part: number;
  messageIds: string[];
  content: string;
  contentHash: string;
  model: string;
  vector: string;
}

let channel: { type: string; name: string | null; lastSeq: bigint } | null;
let rows: Row[];
let chunks: Map<string, Chunk>;
/** The other channels of the workspace, by id. */
let sources: Map<string, string>;
let writeError: Error | undefined;

/** The queries of AiChunkRepository, answered from memory. */
const prisma = {
  $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(prisma),
  $queryRaw: () =>
    Promise.resolve(channel ? [{ name: channel.name, workspace_id: 'w', project_id: 'p' }] : []),
  $executeRaw: (_sql: unknown, { values }: Prisma.Sql) => {
    if (writeError) return Promise.reject(writeError);
    for (let at = 0; at < values.length; at += 13) {
      const [, , windowSeq, part, , , , messageIds, content, contentHash, model, , vector] =
        values.slice(at, at + 13) as [
          string,
          string,
          bigint,
          number,
          string,
          string,
          string,
          string[],
          string,
          string,
          string,
          Date,
          string,
        ];
      const id = `${String(windowSeq)}:${String(part)}`;
      chunks.set(id, { id, windowSeq, part, messageIds, content, contentHash, model, vector });
    }
    return Promise.resolve(0);
  },
  channel: {
    // A copy, as from a database: what is sent later must not change what was read.
    findUnique: () => Promise.resolve(channel && { ...channel }),
    findMany: ({ where }: { where: Prisma.ChannelWhereInput }) => {
      expect(where.workspace).toEqual({ channels: { some: { id: CHANNEL } } });
      const { in: ids } = where.id as { in: string[] };
      const { in: types } = where.type as { in: string[] };
      return Promise.resolve(
        ids.filter((id) => types.includes(sources.get(id) ?? '')).map((id) => ({ id })),
      );
    },
  },
  message: {
    // No threads here: thread-index.spec.ts has them.
    findFirst: () => Promise.resolve(null),
    findMany: ({ where }: { where: { OR: { seq: { gte: bigint; lte: bigint } }[] } }) =>
      Promise.resolve(
        rows
          .filter(
            (row) =>
              row.deletedAt === null &&
              where.OR.some(({ seq }) => row.seq >= seq.gte && row.seq <= seq.lte),
          )
          .map((row) => ({ ...row })),
      ),
  },
  aiChunk: {
    findMany: ({ where }: { where: { windowSeq?: { in: bigint[] } } }) =>
      Promise.resolve(
        [...chunks.values()].filter(
          ({ windowSeq }) => where.windowSeq?.in.includes(windowSeq) ?? true,
        ),
      ),
    // One row per model, however many chunks the channel has.
    groupBy: ({ by }: { by: string[] }) => {
      expect(by).toEqual(['model']);
      return Promise.resolve(
        [...new Set([...chunks.values()].map(({ model }) => model))].map((model) => ({ model })),
      );
    },
    deleteMany: ({ where }: { where: { OR: { id: string; contentHash: string }[] } }) => {
      beforeDelete?.();
      const hit = where.OR.filter(
        ({ id, contentHash }) => chunks.get(id)?.contentHash === contentHash,
      );
      for (const { id } of hit) chunks.delete(id);
      return Promise.resolve({ count: hit.length });
    },
  },
};

const fake = new FakeEmbeddings();
const gate = {
  epoch: vi.fn<ProviderGate['epoch']>(),
  acquire: vi.fn<ProviderGate['acquire']>(),
  throttled: vi.fn<ProviderGate['throttled']>(),
  succeeded: vi.fn<ProviderGate['succeeded']>(),
  settle: vi.fn<ProviderGate['settle']>(),
};
const updateData = vi.fn<(data: unknown) => Promise<void>>();
const moveToDelayed = vi.fn<(timestamp: number, token?: string) => Promise<void>>();
const promote = vi.fn<() => Promise<void>>();
let aiEnabled: () => boolean;
/** Whether the settings can be read. */
let settingsFresh: () => boolean;
/** The snapshot got too old; a read makes it fresh again. */
let snapshotOld: boolean;
let beforeDelete: (() => void) | undefined;
let data: Record<string, string>;

function run({
  batchSize = 10,
  configured = true,
  model = 'bge-m3',
  baseURL = fake.baseUrl,
  job: name = 'reindex-channel',
} = {}): Promise<AiIndexResult> {
  const embedder = new AiEmbedder(
    configured
      ? {
          baseURL,
          apiKey: 'unit-key',
          model,
          batchSize,
          limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 0.8 },
        }
      : null,
    gate as unknown as ProviderGate,
  );
  const settings = settingsStub();
  const isFresh = () => settingsFresh() && !snapshotOld;
  vi.spyOn(settings, 'isFresh').mockImplementation(isFresh);
  vi.spyOn(settings, 'ensureFresh').mockImplementation(() => {
    if (settingsFresh()) snapshotOld = false;
    return Promise.resolve(isFresh());
  });
  vi.spyOn(settings, 'get').mockImplementation(() => aiEnabled());
  const repository = new AiChunkRepository(prisma as unknown as PrismaService);
  const processor = new AiIndexProcessor(
    [
      new ChannelIndexHandler(repository, embedder),
      new ChannelWindowsHandler(repository, embedder),
    ],
    embedder,
    settings,
    new MetricsService(),
    gate as unknown as ProviderGate,
  );
  const job = { name, data, updateData, moveToDelayed, promote };
  return processor.process(job as unknown as Job<Record<string, string>>, 'token');
}
const failure = (options?: Parameters<typeof run>[0]) =>
  run(options).then(
    () => undefined,
    (error: unknown) => error as Error,
  );

function post(count: number, text = SECRET): void {
  for (let added = 0; added < count; added += 1) {
    const seq = channel!.lastSeq + 1n;
    channel!.lastSeq = seq;
    rows.push({
      id: `m${String(seq)}`,
      seq,
      bodyText: `${text} ${String(seq)}`,
      forwardedBody: null,
      forwardedChannelId: null,
      createdAt: new Date('2026-12-22T09:00:00Z'),
      editedAt: null,
      deletedAt: null,
      author: { name: 'Ann' },
    });
  }
}
const edit = (seq: number, bodyText: string) => Object.assign(rows[seq - 1]!, { bodyText });
const remove = (seq: number) =>
  Object.assign(rows[seq - 1]!, { bodyText: '', deletedAt: new Date() });
/** The first slot is given, the second one only after a delay. */
const closeGateAfterOne = () =>
  gate.acquire
    .mockResolvedValueOnce({ allowed: true, day: 1 })
    .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  channel = { type: 'PUBLIC', name: 'general', lastSeq: 0n };
  rows = [];
  chunks = new Map();
  sources = new Map();
  writeError = undefined;
  aiEnabled = () => true;
  settingsFresh = () => true;
  snapshotOld = false;
  beforeDelete = undefined;
  data = { channelId: CHANNEL };
  gate.acquire.mockReset().mockResolvedValue({ allowed: true, day: 1 });
  gate.throttled.mockReset().mockImplementation((_key, ms) => Promise.resolve(ms ?? 1000));
  gate.succeeded.mockReset().mockResolvedValue(undefined);
  gate.settle.mockReset().mockResolvedValue(undefined);
  updateData.mockReset().mockImplementation((next) => {
    data = next as typeof data;
    return Promise.resolve();
  });
  moveToDelayed.mockReset().mockResolvedValue(undefined);
  promote.mockReset().mockResolvedValue(undefined);
  gate.epoch.mockReset().mockResolvedValue('0');
  for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs a fresh job, as a second command does, and returns the texts it sent. */
async function rerun(): Promise<string[]> {
  fake.reset();
  data = { channelId: CHANNEL };
  await run();
  return fake.inputs.flat();
}

describe('ai.index reindex-channel', () => {
  it('stores a chunk per window with the vector of its text', async () => {
    post(25);

    expect(await run()).toEqual({
      outcome: 'DONE',
      counts: {
        windows: 2,
        embedded: 2,
        unchanged: 0,
        deleted: 0,
        stale: 0,
        refused: 0,
        unsettled: 0,
      },
      threads: 0,
      upToSeq: '25',
    });

    expect(fake.requests).toHaveLength(1);
    expect([...chunks.keys()]).toEqual(['1:0', '11:0']);
    for (const { content, vector } of chunks.values()) {
      expect(vector).toBe(`[${fakeEmbedding(content).join(',')}]`);
    }
    expect(gate.acquire.mock.calls[0]?.[1]).toBe(AI_PRIORITY.BULK);
  });

  it('makes no model call when it runs again and nothing changed', async () => {
    post(125);
    await run();
    expect(fake.inputs.flat()).toHaveLength(12);

    expect(await rerun()).toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });

  it('embeds only the windows a change touches', async () => {
    post(25);
    await run();

    post(1);
    expect(await rerun()).toHaveLength(1);
    edit(5, 'edited');
    expect(await rerun()).toEqual([expect.stringContaining('edited')]);
    remove(15);
    expect(await rerun()).toHaveLength(2);
    expect([...chunks.values()].flatMap(({ messageIds }) => messageIds)).not.toContain('m15');
  });

  it('deletes the row of a window without text and calls no model for it', async () => {
    post(3);
    await run();
    for (const seq of [1, 2, 3]) remove(seq);

    expect(await rerun()).toEqual([]);
    expect(chunks.size).toBe(0);
  });

  it('deletes the parts a shorter text no longer has', async () => {
    post(20, 'w'.repeat(1500));
    await run();
    expect(chunks.size).toBeGreaterThan(2);
    for (let seq = 1; seq <= 20; seq += 1) edit(seq, 'short');

    await rerun();

    expect([...chunks.keys()]).toEqual(['1:0']);
  });

  it('drops a vector whose text was edited or deleted while the provider worked', async () => {
    post(35);
    fake.whileOpen = () => {
      fake.whileOpen = undefined;
      edit(2, 'newer text');
      remove(35);
    };

    // The new texts go in the same run, so DONE means that the index is up to date.
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 3, stale: 2 } });

    expect(fake.inputs.map((inputs) => inputs.length)).toEqual([3, 2]);
    expect(chunks.get('1:0')?.content).toContain('newer text');
    expect(chunks.get('21:0')?.messageIds).not.toContain('m35');
    expect(await rerun()).toEqual([]);
  });

  describe('a text that changes before its call', () => {
    /** Changes the channel while the call waits for its slot, `times` times. */
    function whileWaiting(change: () => void, times = 1): void {
      gate.acquire.mockImplementation(() => {
        if (times > 0) change();
        times -= 1;
        return Promise.resolve({ allowed: true, day: 1 });
      });
    }

    it.each([
      ['deleted', () => remove(32)],
      ['edited', () => edit(32, 'newer')],
    ])('is not sent once it is %s, and the rest of its batch still is', async (_name, change) => {
      post(35);
      edit(32, 'private words');
      whileWaiting(change);

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 3, stale: 0 } });

      expect(fake.inputs.map((inputs) => inputs.length)).toEqual([3]);
      expect(fake.inputs.flat().join()).not.toContain('private words');
      // The call that was not made costs no tokens.
      expect(gate.settle.mock.calls[0]?.[2]).toBeLessThan(0);
    });

    it('is not sent once its channel is deleted', async () => {
      post(5);
      whileWaiting(() => {
        channel = null;
      });

      expect(await run()).toMatchObject({ outcome: 'SKIPPED' });
      expect(fake.requests).toHaveLength(0);
    });

    it('is not sent when the switch goes off while its messages are read again', async () => {
      post(5);
      let reads = 0;
      const { findMany } = prisma.message;
      vi.spyOn(prisma.message, 'findMany').mockImplementation((query) => {
        reads += 1;
        if (reads === 3) aiEnabled = () => false;
        return findMany(query);
      });

      expect(await run()).toMatchObject({ outcome: 'DISABLED' });
      expect(fake.requests).toHaveLength(0);
    });

    it('is not sent after a wait for the settings that follows its last read', async () => {
      post(5);
      let reads = 0;
      const { findMany } = prisma.message;
      vi.spyOn(prisma.message, 'findMany').mockImplementation((query) => {
        reads += 1;
        // The third read is the last one before the call. To read the settings again would work.
        if (reads === 3) snapshotOld = true;
        return findMany(query);
      });

      expect(await failure()).toBeInstanceOf(DelayedError);
      expect(fake.requests).toHaveLength(0);

      // No try is spent: the job reads everything again and goes on.
      expect(data).toEqual({ channelId: CHANNEL });
      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
    });

    it('is left out after three tries, and its old row goes', async () => {
      post(35);
      await run();
      edit(5, 'first edit');
      fake.reset();
      data = { channelId: CHANNEL };
      let version = 0;
      whileWaiting(() => {
        version += 1;
        edit(5, `edit ${String(version)}`);
      }, Infinity);

      expect(await run()).toMatchObject({
        outcome: 'PARTIAL',
        counts: { embedded: 0, unchanged: 2, deleted: 1, unsettled: 1 },
      });

      expect(gate.acquire.mock.calls.length).toBe(3 + 1);
      expect(fake.requests).toHaveLength(0);
      expect([...chunks.keys()]).toEqual(['11:0', '21:0']);
      expect(data.unsettled).toBe('1');
    });
  });

  it('does not send a text for ever that changes under every call, over many slices too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    post(5);
    fake.whileOpen = () => {
      vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
      edit(5, `edit ${String(fake.requests.length)}`);
    };

    let paused = 0;
    let result: AiIndexResult | undefined;
    while (result === undefined && paused < 10) {
      try {
        result = await run();
      } catch (error) {
        expect(error).toBeInstanceOf(DelayedError);
        paused += 1;
      }
    }

    // Not a failure either: the provider did answer.
    expect(result).toMatchObject({ outcome: 'PARTIAL', counts: { unsettled: 1 } });
    expect(fake.requests).toHaveLength(3);
  });

  describe('text forwarded to the channel', () => {
    const SOURCE = '0198c1a2-0000-7000-8000-0000000000b1';
    const forwarded = (seq: number, bodyText: string, source: string | null = SOURCE) =>
      Object.assign(rows[seq - 1]!, {
        bodyText,
        forwardedBody: `**words** of the source ${String(seq)}`,
        forwardedChannelId: source,
      });

    it.each(['PUBLIC', 'PRIVATE'])('is indexed from a %s channel', async (type) => {
      post(2);
      sources.set(SOURCE, type);
      forwarded(2, 'my note');

      await run();

      expect(chunks.get('1:0')?.content).toMatch(/\nmy note\nwords of the source 2$/);
    });

    it.each([
      ['a direct conversation', SOURCE, 'DM'],
      ['a group conversation', SOURCE, 'GROUP'],
      ['a channel that is gone', SOURCE, undefined],
      ['an unknown place', null, undefined],
    ])('is left out from %s, and the note stays', async (_name, source, type) => {
      post(3);
      if (type !== undefined) sources.set(SOURCE, type);
      forwarded(2, 'my note', source);
      // Without a note nothing is left of the message.
      forwarded(3, '', source);

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

      expect(fake.inputs.flat()).toEqual([expect.stringMatching(/\nmy note$/)]);
      expect(fake.inputs.flat().join()).not.toContain('words of the source');
      expect(chunks.get('1:0')?.messageIds).toEqual(['m1', 'm2']);
      // The next run builds the same text.
      expect(await rerun()).toEqual([]);
    });

    it('is not sent when its source goes while the call waits for its slot', async () => {
      post(1);
      sources.set(SOURCE, 'PRIVATE');
      forwarded(1, 'my note');
      gate.acquire.mockImplementationOnce(() => {
        sources.delete(SOURCE);
        return Promise.resolve({ allowed: true, day: 1 });
      });

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, stale: 0 } });

      expect(fake.inputs.flat()).toEqual([expect.stringMatching(/\nmy note$/)]);
    });

    it('loses its vector when its source goes while the provider works', async () => {
      post(1);
      sources.set(SOURCE, 'PRIVATE');
      forwarded(1, 'my note');
      fake.whileOpen = () => {
        sources.delete(SOURCE);
      };

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, stale: 1 } });

      expect(chunks.get('1:0')?.content).toMatch(/\nmy note$/);
    });

    it('costs one query for all sources of a read', async () => {
      post(20);
      for (let seq = 1; seq <= 20; seq += 1) {
        const source = `source-${String(seq % 5)}`;
        sources.set(source, 'PUBLIC');
        forwarded(seq, 'my note', source);
      }
      const messageReads = vi.spyOn(prisma.message, 'findMany');
      const sourceReads = vi.spyOn(prisma.channel, 'findMany');

      await run();

      expect(sourceReads).toHaveBeenCalledTimes(messageReads.mock.calls.length);
    });
  });

  describe('after a change of the model', () => {
    it('starts a paused channel from the beginning', async () => {
      post(520);
      edit(5, 'unusable-text');
      fake.answer = { zeroFor: 'unusable-text' };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failure({ batchSize: 50 })).toBeInstanceOf(DelayedError);
      expect(data).toMatchObject({ cursor: '501', leftOut: '1' });
      fake.reset();

      // The new model can read that text.
      expect(await run({ batchSize: 50, model: 'next' })).toMatchObject({
        outcome: 'DONE',
        counts: { windows: 51, embedded: 51, refused: 0 },
      });
      expect(new Set([...chunks.values()].map(({ model }) => model))).toEqual(
        new Set([stored('next')]),
      );
    });

    it('sends everything again when only the endpoint changed', async () => {
      post(25);
      await run();
      fake.reset();
      data = { channelId: CHANNEL };

      const other = new FakeEmbeddings();
      await other.start();
      try {
        expect(await run({ baseURL: other.baseUrl })).toMatchObject({
          outcome: 'DONE',
          counts: { embedded: 2, unchanged: 0 },
        });
        const model = storedModelName({ model: 'bge-m3', baseURL: other.baseUrl });
        expect([...chunks.values()].map((chunk) => chunk.model)).toEqual([model, model]);
        // The provider still gets the name it knows.
        expect(other.requests.map(({ body }) => body.model)).toEqual(['bge-m3']);
      } finally {
        await other.stop();
      }
    });

    it('does not say DONE while a row of the other model is there', async () => {
      post(35);
      await run();
      const late = chunks.get('1:0')!;
      fake.reset();
      data = { channelId: CHANNEL };
      fake.whileOpen = () => {
        // A worker of the old version writes its last vector, after this page has passed the row.
        if (fake.requests.length === 3) chunks.set('1:0', late);
      };

      expect(await run({ batchSize: 1, model: 'next' })).toMatchObject({ outcome: 'PARTIAL' });
      expect(vi.mocked(Logger.prototype.warn).mock.calls.join()).toContain('another model');

      fake.reset();
      data = { channelId: CHANNEL };
      expect(await run({ model: 'next' })).toMatchObject({
        outcome: 'DONE',
        counts: { embedded: 1, unchanged: 2 },
      });
    });
  });

  it('does not put back the row of a window emptied while the provider worked', async () => {
    post(2);
    fake.whileOpen = () => {
      remove(1);
      remove(2);
    };

    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 0, stale: 1 } });
    expect(chunks.size).toBe(0);
  });

  it.each(['DM', 'GROUP'])('skips a %s conversation, even one with a name', async (type) => {
    channel = { type, name: 'pair', lastSeq: 0n };
    post(5);

    expect(await run()).toMatchObject({ outcome: 'SKIPPED' });
    expect(fake.requests).toHaveLength(0);
  });

  it('indexes a private channel and skips a deleted one', async () => {
    channel!.type = 'PRIVATE';
    post(5);
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    channel = null;
    expect(await run()).toMatchObject({ outcome: 'SKIPPED' });
  });

  it('sends nothing without a provider or with the AI switched off', async () => {
    post(5);

    expect(await run({ configured: false })).toEqual({ outcome: 'DISABLED' });
    aiEnabled = () => false;
    expect(await run()).toEqual({ outcome: 'DISABLED' });
    expect(fake.requests).toHaveLength(0);
  });

  it('stops before the next call when the AI is switched off meanwhile', async () => {
    post(35);
    fake.whileOpen = () => {
      aiEnabled = () => false;
    };

    expect(await run({ batchSize: 1 })).toMatchObject({ outcome: 'DISABLED' });
    expect(fake.requests).toHaveLength(1);
  });

  it('waits, and sends nothing, until the system settings are read', async () => {
    post(5);
    settingsFresh = () => false;
    const now = Date.now();

    expect(await failure()).toBeInstanceOf(DelayedError);

    expect(moveToDelayed.mock.calls[0]?.[0]).toBeGreaterThan(now);
    // Not even a slot of the provider is taken.
    expect(gate.acquire).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
    settingsFresh = () => true;
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
  });

  it('waits before the next call when the settings cannot be read any more', async () => {
    post(35);
    fake.whileOpen = () => {
      settingsFresh = () => false;
    };

    expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);

    expect(fake.requests).toHaveLength(1);
    expect(moveToDelayed).toHaveBeenCalledOnce();
    const logged = vi.mocked(Logger.prototype.warn).mock.calls.join();
    expect(logged).toContain('nothing more is sent');
    expect(logged).not.toContain(SECRET);

    // The job goes on where it was once they can be read, and does what they say.
    fake.reset();
    settingsFresh = () => true;
    expect(await run({ batchSize: 1 })).toMatchObject({ outcome: 'DONE', counts: { embedded: 2 } });
    expect(fake.requests).toHaveLength(2);
  });

  it('asks the switch after the wait for a slot, as the last thing before a call', async () => {
    post(5);
    gate.acquire.mockImplementation(() => {
      aiEnabled = () => false;
      return Promise.resolve({ allowed: true, day: 1 });
    });

    expect(await run()).toMatchObject({ outcome: 'DISABLED' });
    expect(fake.requests).toHaveLength(0);
  });

  it('does not send a message deleted between two batches of a page', async () => {
    post(35);
    edit(32, 'deleted later');
    fake.whileOpen = () => {
      if (fake.requests.length === 1) remove(32);
    };

    expect(await run({ batchSize: 1 })).toMatchObject({ counts: { embedded: 3, stale: 0 } });

    expect(fake.requests).toHaveLength(3);
    expect(fake.inputs.flat().join('\n')).not.toContain('deleted later');
    expect(chunks.get('21:0')?.messageIds).not.toContain('m32');
  });

  it('deletes the rows of a window emptied while an earlier batch was out', async () => {
    post(35);
    await run();
    expect([...chunks.keys()]).toEqual(['1:0', '11:0', '21:0']);
    edit(5, 'edited');
    edit(35, 'edited');
    fake.reset();
    fake.whileOpen = () => {
      for (let seq = 21; seq <= 35; seq += 1) remove(seq);
    };
    data = { channelId: CHANNEL };

    // Window 1 is out when the messages of window 21 go; window 11 was up to date before that.
    expect(await run({ batchSize: 1 })).toMatchObject({ outcome: 'DONE', counts: { deleted: 1 } });

    expect(fake.requests).toHaveLength(1);
    expect([...chunks.keys()]).toEqual(['1:0', '11:0']);
  });

  it('deletes the surplus parts of a window that shrank while an earlier batch was out', async () => {
    post(35);
    for (let seq = 31; seq <= 35; seq += 1) edit(seq, 'w'.repeat(1500));
    await run();
    const parts = () => [...chunks.values()].filter(({ windowSeq }) => windowSeq === 21n);
    expect(parts().length).toBeGreaterThan(1);
    const [first] = parts();
    edit(5, 'edited');
    edit(35, `edited ${'w'.repeat(1500)}`);
    fake.reset();
    fake.whileOpen = () => {
      for (let seq = 33; seq <= 35; seq += 1) remove(seq);
    };
    data = { channelId: CHANNEL };

    await run({ batchSize: 1 });

    // What is left of window 21 was up to date, so no call for it cleaned up.
    expect(fake.requests).toHaveLength(1);
    expect(parts()).toEqual([first]);
  });

  it('sends every part of windows that need more than one call', async () => {
    post(35, 'w'.repeat(1500));

    expect(await run({ batchSize: 4 })).toMatchObject({ outcome: 'DONE', counts: { stale: 0 } });

    // Each part went out once.
    expect(chunks.size).toBeGreaterThan(4);
    expect(fake.inputs.flat()).toHaveLength(chunks.size);
    expect(await rerun()).toEqual([]);
  });

  it('sends a part that changes under every call three times and goes on with the rest', async () => {
    const long = 'w'.repeat(1500);
    post(5, long);
    fake.whileOpen = () => {
      if (fake.requests.length > 10) throw new Error('the same part is sent again and again');
      edit(1, `${String(fake.requests.length)} ${long}`);
    };

    expect(await run({ batchSize: 1 })).toMatchObject({
      outcome: 'PARTIAL',
      counts: { stale: 3, unsettled: 1 },
    });

    expect(chunks.has('1:0')).toBe(false);
    expect(chunks.size).toBe(fake.requests.length - 3);
  });

  it.each([
    ['wakes itself when the gate was released before it slept', '1', 1],
    ['sleeps when there was no release', '0', 0],
  ])('%s (UL-848)', async (_name, after, promoted) => {
    post(5);
    gate.acquire
      .mockReset()
      .mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 60_000 });
    gate.epoch.mockResolvedValueOnce('0').mockResolvedValue(after);

    await expect(run()).rejects.toBeInstanceOf(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledOnce();
    expect(promote).toHaveBeenCalledTimes(promoted);
    // Before the gate is asked, and once the job sleeps.
    expect(gate.epoch.mock.calls).toEqual([['embed:shared'], ['embed:shared']]);
  });

  it('waits for the gate without losing what it has written', async () => {
    post(35);
    gate.acquire
      .mockResolvedValueOnce({ allowed: true, day: 1 })
      .mockResolvedValueOnce({ allowed: false, reason: 'day', retryInMs: 60_000 });
    const now = Date.now();

    expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);

    const [wakeAt, token] = moveToDelayed.mock.calls[0]!;
    expect(wakeAt).toBeGreaterThanOrEqual(now + 60_000);
    expect(token).toBe('token');
    expect([...chunks.keys()]).toEqual(['1:0']);

    fake.reset();
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 2, unchanged: 1 } });
    expect(fake.inputs.flat()).toHaveLength(2);
  });

  it('retries a request that timed out at the provider', async () => {
    post(5);
    fake.failures = [{ status: 408 }];

    const error = await failure();

    expect(error).toBeInstanceOf(AiEmbedFailedError);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
  });

  it('retries a 500 and then sends only what is missing', async () => {
    post(35);
    fake.failures = [null, { status: 500 }];

    const error = await failure({ batchSize: 1 });

    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(error?.message).not.toContain(SECRET);
    expect([...chunks.keys()]).toEqual(['1:0']);
    expect(await rerun()).toHaveLength(2);
  });

  it.each([
    ['a missing vector', () => (fake.answer = { missing: 1 })],
    ['a wrong size', () => (fake.answer = { dimension: 768 })],
    ['a refused key', () => (fake.failures = [{ status: 401 }])],
    ['a spent quota', () => (fake.failures = [{ status: 429, code: 'insufficient_quota' }])],
  ])('does not retry after %s', async (_name, arrange) => {
    post(25);
    arrange();

    const error = await failure();

    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(error?.message).not.toContain(SECRET);
    expect(chunks.size).toBe(0);
  });

  describe('a text the model has no usable vector for', () => {
    const BAD = 'unusable-text';
    const warnings = () => JSON.stringify(vi.mocked(Logger.prototype.warn).mock.calls);

    it('is left out and logged by its place, and the rest is indexed', async () => {
      post(45);
      edit(25, `${SECRET} ${BAD}`);
      fake.answer = { zeroFor: BAD };

      expect(await run()).toMatchObject({
        outcome: 'PARTIAL',
        counts: { embedded: 2, refused: 2 },
      });

      expect([...chunks.keys()]).toEqual(['1:0', '31:0']);
      expect(vi.mocked(Logger.prototype.log).mock.calls.join()).toMatch(/PARTIAL .*refused=2/);
      expect(warnings()).toContain('11:0,21:0 (no_direction)');
      expect(warnings()).not.toContain(SECRET);
      // The good vectors of that answer are kept: nothing is paid for twice.
      expect(fake.requests).toHaveLength(1);
      // Once its page is done only the number stays with the job.
      expect(data).toEqual({
        channelId: CHANNEL,
        basis: basis(),
        cursor: '41',
        upTo: '45',
        leftOut: '2',
      });

      // The next command asks for these two only, once.
      fake.reset();
      fake.answer = { zeroFor: BAD };
      data = { channelId: CHANNEL };
      expect(await run()).toMatchObject({
        outcome: 'PARTIAL',
        counts: { unchanged: 2, refused: 2 },
      });
      expect(fake.inputs.map((inputs) => inputs.length)).toEqual([2]);
    });

    it('is not kept for a number the column cannot hold either', async () => {
      post(5);
      fake.answer = { tooLarge: true };

      expect(await failure()).toBeInstanceOf(UnrecoverableError);
      expect(chunks.size).toBe(0);
      expect(warnings()).toContain('1:0 (not_a_number)');
    });

    it('fails the job, once, when nothing of the channel is in the index after it', async () => {
      post(45);
      fake.answer = { failFor: SECRET };

      const error = await failure();

      // Unrecoverable: another attempt would pay for the same answers.
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(error?.message).toBe(
        `AI index: nothing of the channel ${CHANNEL} is in the index, chunks left out: 4`,
      );
      expect(fake.requests).toHaveLength(5);
    });

    it('fails the job after a delay too', async () => {
      post(25);
      fake.answer = { failFor: SECRET };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);

      expect(await failure({ batchSize: 1 })).toBeInstanceOf(UnrecoverableError);
    });

    it('keeps the rows of another model while their text is the current one', async () => {
      post(45);
      await run();
      edit(5, 'edited');
      remove(15);
      fake.reset();
      fake.answer = { failFor: '#general' };
      data = { channelId: CHANNEL };

      expect(await failure({ model: 'wrong' })).toBeInstanceOf(UnrecoverableError);

      // The texts of 1:0 and 11:0 are not the channel's any more.
      expect([...chunks.keys()]).toEqual(['21:0', '31:0']);

      // With the right name again only those two are paid for.
      expect(await rerun()).toHaveLength(2);
    });

    it('takes the row of its older text with it', async () => {
      post(25);
      await run();
      edit(5, BAD);
      fake.answer = { zeroFor: BAD };
      data = { channelId: CHANNEL };

      expect(await run()).toMatchObject({ outcome: 'PARTIAL', counts: { deleted: 1, refused: 1 } });
      expect([...chunks.keys()]).toEqual(['11:0']);
    });

    it('is not sent again by a job that was delayed after it', async () => {
      post(25);
      edit(5, BAD);
      fake.answer = { zeroFor: BAD };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });

      expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);
      // Numbers only.
      expect(data).toEqual({
        channelId: CHANNEL,
        basis: basis(),
        cursor: '1',
        tries: '1:0=1',
        refused: expect.stringMatching(/^1:0:[0-9a-f]{64}$/) as unknown,
        leftOut: '1',
      });

      fake.reset();
      fake.answer = { zeroFor: BAD };
      // The run before it left one out: the result says so for the whole job.
      expect(await run({ batchSize: 1 })).toMatchObject({
        outcome: 'PARTIAL',
        counts: { embedded: 1, refused: 1 },
      });
      expect(fake.inputs.flat()).toHaveLength(1);
      expect([...chunks.keys()]).toEqual(['11:0']);
    });

    it('is tried again by a delayed job when it was edited meanwhile', async () => {
      post(25);
      edit(5, BAD);
      fake.answer = { zeroFor: BAD };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);
      edit(5, 'fine now');

      // The refusal was of the old text: nothing is left out any more.
      expect(await run({ batchSize: 1 })).toMatchObject({
        outcome: 'DONE',
        counts: { embedded: 2, refused: 0 },
      });
      expect(chunks.get('1:0')?.content).toContain('fine now');
    });

    it('is not counted any more when its messages were deleted before the job went on', async () => {
      post(25);
      edit(5, BAD);
      fake.answer = { zeroFor: BAD };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);
      for (let seq = 1; seq <= 20; seq += 1) remove(seq);

      expect(await run({ batchSize: 1 })).toMatchObject({
        outcome: 'DONE',
        counts: { refused: 0 },
      });
      expect([...chunks.keys()]).toEqual(['11:0']);
    });

    it('is tried again in the same run when it was edited during the refused call', async () => {
      post(5);
      edit(5, BAD);
      fake.answer = { zeroFor: BAD };
      fake.whileOpen = () => {
        fake.whileOpen = undefined;
        edit(5, 'fine now');
      };

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, refused: 0 } });
      expect(chunks.get('1:0')?.content).toContain('fine now');
    });

    it('does not delete a row that another job replaced after it was read', async () => {
      post(15);
      await run();
      const old = chunks.get('1:0')!;
      edit(5, BAD);
      fake.reset();
      fake.answer = { zeroFor: BAD };
      data = { channelId: CHANNEL };
      beforeDelete = () => {
        chunks.set('1:0', { ...old, contentHash: 'newer' });
      };

      expect(await run()).toMatchObject({ counts: { deleted: 0, refused: 1 } });
      expect(chunks.get('1:0')?.contentHash).toBe('newer');
    });

    it('keeps the row another job stored for a newer text meanwhile', async () => {
      post(5);
      await run();
      edit(5, BAD);
      fake.reset();
      fake.answer = { zeroFor: BAD };
      fake.whileOpen = async () => {
        fake.whileOpen = undefined;
        edit(5, 'newer');
        data = { channelId: CHANNEL };
        await run();
      };
      data = { channelId: CHANNEL };

      expect(await run()).toMatchObject({ outcome: 'DONE', counts: { deleted: 0, refused: 0 } });

      expect(chunks.get('1:0')?.content).toContain('newer');
    });

    it('is found by itself when the provider refuses its whole batch', async () => {
      post(45);
      edit(5, BAD);
      fake.answer = { failFor: BAD };

      expect(await run()).toMatchObject({
        outcome: 'PARTIAL',
        counts: { embedded: 3, refused: 1 },
      });

      expect([...chunks.keys()]).toEqual(['11:0', '21:0', '31:0']);
      expect(warnings()).toContain('1:0 (BadRequestError, status 400)');
      expect(warnings()).not.toContain(SECRET);
      // The batch once, then one by one.
      expect(fake.inputs.map((inputs) => inputs.length)).toEqual([4, 1, 1, 1, 1]);
    });

    it('does not cost its batch again after a delay, and only its page goes one by one', async () => {
      post(1010);
      edit(5, BAD);
      fake.answer = { failFor: BAD };
      gate.acquire
        .mockResolvedValueOnce({ allowed: true, day: 1 })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failure()).toBeInstanceOf(DelayedError);
      expect(data).toEqual({ channelId: CHANNEL, basis: basis(), cursor: '1', single: '1' });

      fake.reset();
      fake.answer = { failFor: BAD };
      expect(await run()).toMatchObject({ outcome: 'PARTIAL', counts: { refused: 1 } });
      expect(fake.inputs.map((inputs) => inputs.length)).toEqual([
        ...Array.from({ length: 50 }, () => 1),
        ...Array.from({ length: 5 }, () => 10),
      ]);
    });

    it('fails the job when the provider refuses every request', async () => {
      post(490);
      fake.answer = { failFor: SECRET };

      expect(await failure()).toBeInstanceOf(UnrecoverableError);
      expect(fake.requests).toHaveLength(1 + AI_INDEX_MAX_REFUSED);
    });

    it('counts them page by page, so a long channel with a few on each is indexed', async () => {
      post(1010);
      // Each in two windows, and 14 on each of the two pages.
      const bad = [1, 2].flatMap((page) =>
        Array.from({ length: 7 }, (_, at) => page * 500 - 25 - at * 20),
      );
      for (const seq of bad) edit(seq, BAD);
      fake.answer = { zeroFor: BAD };

      expect(await run()).toMatchObject({
        outcome: 'PARTIAL',
        counts: { embedded: 72, refused: 28 },
      });
    });

    it('fails the job when there are too many: then the provider is broken', async () => {
      post(490);
      fake.answer = { zeroFor: SECRET };

      const error = await failure();

      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(error?.message).not.toContain(SECRET);
      expect(fake.inputs.flat()).toHaveLength(AI_INDEX_MAX_REFUSED);
    });
  });

  describe('messages sent after the last window was read', () => {
    /** Adds messages right after the job has saved that its windows are done. */
    const postAfterPage = (count: number) => {
      updateData.mockImplementation((next) => {
        data = next as typeof data;
        if (data.cursor === '11' && channel!.lastSeq === 5n) post(count);
        return Promise.resolve();
      });
    };

    it('wait for the next run when they open no window, and the result says so', async () => {
      post(5);
      postAfterPage(3);

      expect(await run()).toMatchObject({ outcome: 'DONE', upToSeq: '5' });
      expect(vi.mocked(Logger.prototype.log).mock.calls.join()).toContain('DONE upToSeq=5 ');

      expect(await rerun()).toEqual([expect.stringContaining(`${SECRET} 8`)]);
    });

    it('are read with the window that was not full, once they open the next one', async () => {
      post(5);
      postAfterPage(20);

      expect(await run()).toMatchObject({ outcome: 'DONE', upToSeq: '25' });

      // Messages 6 to 10 are in the first window only.
      expect(chunks.get('1:0')?.messageIds).toHaveLength(20);
      expect(await rerun()).toEqual([]);
    });

    it('are not in what a paused job says it has read', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      post(5);
      fake.whileOpen = () => {
        vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
      };
      expect(await failure()).toBeInstanceOf(DelayedError);
      expect(data).toEqual({ channelId: CHANNEL, basis: basis(), cursor: '11', upTo: '5' });
      post(3);

      expect(await run()).toMatchObject({ outcome: 'DONE', upToSeq: '5' });
    });

    describe('when a text of the window that was not full had been left out', () => {
      const BAD = 'unusable-text';
      /** The slice ends with the save after the first window. */
      const pauseAfterPage = () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let paused = false;
        updateData.mockImplementation((next) => {
          data = next as typeof data;
          if (data.cursor === '11' && !paused) {
            paused = true;
            vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
          }
          return Promise.resolve();
        });
      };
      /** One window with a refused text, and a job that waits behind it. */
      async function pausedAfterRefusal() {
        pauseAfterPage();
        post(5);
        edit(5, BAD);
        fake.answer = { zeroFor: BAD };
        expect(await failure()).toBeInstanceOf(DelayedError);
        expect(data).toMatchObject({ cursor: '11', upTo: '5', leftOut: '1' });
        fake.requests.length = 0;
      }

      it('counts it no longer once it is fixed', async () => {
        await pausedAfterRefusal();
        edit(5, 'good');
        post(20);

        expect(await run()).toMatchObject({
          outcome: 'DONE',
          upToSeq: '25',
          counts: { embedded: 2, refused: 0 },
        });
      });

      it('counts it once when its window has grown and is refused again', async () => {
        await pausedAfterRefusal();
        post(20);

        expect(await run()).toMatchObject({
          outcome: 'PARTIAL',
          counts: { embedded: 1, refused: 1 },
        });
      });

      it('does not send it again while its window has the same text', async () => {
        await pausedAfterRefusal();
        post(20);
        for (let seq = 6; seq <= 20; seq += 1) remove(seq);

        expect(await run()).toMatchObject({
          outcome: 'PARTIAL',
          counts: { embedded: 1, refused: 1 },
        });
        expect(fake.inputs.flat().join()).not.toContain(BAD);
      });

      it('gives a text that kept changing new tries, and counts it anew', async () => {
        pauseAfterPage();
        post(5);
        fake.whileOpen = () => {
          edit(5, `edit ${String(fake.requests.length)}`);
        };
        expect(await failure()).toBeInstanceOf(DelayedError);
        expect(data).toMatchObject({ unsettled: '1', lastUnsettled: '1' });
        fake.whileOpen = undefined;
        post(20);

        expect(await run()).toMatchObject({
          outcome: 'DONE',
          counts: { embedded: 2, unsettled: 0 },
        });
      });

      it('takes it off the count once, also when the job waits again after the second read', async () => {
        pauseAfterPage();
        post(5);
        fake.whileOpen = () => {
          edit(5, `edit ${String(fake.requests.length)}`);
        };
        expect(await failure()).toBeInstanceOf(DelayedError);
        fake.whileOpen = undefined;
        post(20);
        closeGateAfterOne();
        expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);
        expect(data).toMatchObject({ cursor: '11', tries: '1:0=1' });

        expect(await run()).toMatchObject({
          outcome: 'DONE',
          counts: { embedded: 1, unsettled: 0 },
        });
      });
    });

    it('do not make it read a full window twice', async () => {
      post(520);

      // 50 windows on the first page, one on the second.
      expect(await run({ batchSize: 50 })).toMatchObject({
        upToSeq: '520',
        counts: { windows: 51, unchanged: 0 },
      });
    });
  });

  it('gives its slot back after a slice and goes on from there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    post(520);
    fake.whileOpen = () => {
      vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
    };

    expect(await failure({ batchSize: 50 })).toBeInstanceOf(DelayedError);
    expect(data).toEqual({ channelId: CHANNEL, basis: basis(), cursor: '501', upTo: '520' });
    expect(chunks.size).toBe(50);

    fake.whileOpen = undefined;
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { windows: 1, embedded: 1 } });
  });

  it('pauses in the middle of a page and sends only the rest afterwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    post(35);
    fake.whileOpen = () => {
      vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
    };

    expect(await failure({ batchSize: 1 })).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(Date.now(), 'token');
    // The page is not done, so the job starts it again.
    expect(data).toEqual({ channelId: CHANNEL, basis: basis(), cursor: '1', tries: '1:0=1' });
    expect([...chunks.keys()]).toEqual(['1:0']);

    fake.reset();
    expect(await run()).toMatchObject({ outcome: 'DONE', counts: { embedded: 2, unchanged: 1 } });
    expect(fake.inputs.flat()).toHaveLength(2);
  });

  it.each([
    ['APIConnectionTimeoutError', 403, true],
    ['APIConnectionTimeoutError', 503, false],
    ['APIConnectionTimeoutError', undefined, false],
    ['APIUserAbortError', undefined, true],
  ])('decides by the status before the kind: %s with %s', async (kind, status, final) => {
    post(5);
    vi.spyOn(AiEmbedder.prototype, 'embed').mockRejectedValue(new AiEmbedFailedError(kind, status));

    expect((await failure()) instanceof UnrecoverableError).toBe(final);
  });

  it('keeps message text out of logs, the job and the error of a failed write', async () => {
    post(25);
    await run();
    writeError = Object.assign(new Error(`Failing row contains (${SECRET})`), { code: 'P2010' });
    edit(3, SECRET);
    data = { channelId: CHANNEL };
    const error = await failure();

    expect(error?.message).toBe('AI index: the chunks were not written (P2010)');
    expect(error?.cause).toBeUndefined();
    const logged = (['log', 'warn', 'error', 'debug', 'verbose'] as const).flatMap(
      (method) => vi.mocked(Logger.prototype[method]).mock.calls,
    );
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([logged, updateData.mock.calls])).not.toContain(SECRET);
  });
});

describe('ai.index reindex-windows', () => {
  const windows = (seq: string, options: Parameters<typeof run>[0] = {}) => {
    data = { channelId: CHANNEL, seq };
    return run({ ...options, job: 'reindex-windows' });
  };

  it('embeds only the windows that hold the message, ahead of bulk work', async () => {
    post(45);

    expect(await windows('15')).toEqual({
      outcome: 'DONE',
      counts: {
        windows: 2,
        embedded: 2,
        unchanged: 0,
        deleted: 0,
        stale: 0,
        refused: 0,
        unsettled: 0,
      },
    });

    expect([...chunks.keys()]).toEqual(['1:0', '11:0']);
    expect(gate.acquire.mock.calls.map(([, priority]) => priority)).toEqual([
      AI_PRIORITY.BACKGROUND,
    ]);
    fake.reset();
    await windows('15');
    expect(fake.requests).toHaveLength(0);
  });

  it('builds the windows without a deleted message', async () => {
    post(25);
    await run();
    remove(15);
    fake.reset();

    expect(await windows('15')).toMatchObject({ outcome: 'DONE', counts: { embedded: 2 } });

    expect([...chunks.values()].flatMap(({ messageIds }) => messageIds)).not.toContain('m15');
  });

  it('leaves no row for a window whose messages are all deleted', async () => {
    post(2);
    await run();
    remove(1);
    remove(2);
    fake.reset();

    expect(await windows('1')).toMatchObject({ outcome: 'DONE', counts: { deleted: 1 } });

    expect(chunks.size).toBe(0);
    expect(fake.requests).toHaveLength(0);
  });

  it.each([
    ['missing', null],
    ['direct', { type: 'DM', name: null, lastSeq: 5n }],
    ['group', { type: 'GROUP', name: null, lastSeq: 5n }],
  ])('skips a %s channel', async (_name, value) => {
    post(5);
    channel = value;

    expect(await windows('1')).toEqual({ outcome: 'SKIPPED' });
    expect(fake.requests).toHaveLength(0);
  });

  it('ends without a call when indexing is off or has no provider', async () => {
    post(5);

    expect(await windows('1', { configured: false })).toEqual({ outcome: 'DISABLED' });
    aiEnabled = () => false;
    expect(await windows('1')).toEqual({ outcome: 'DISABLED' });
    expect(fake.requests).toHaveLength(0);
  });

  /** Runs the same job again, with the data it has saved. */
  const again = (options: Parameters<typeof run>[0] = {}) =>
    run({ ...options, job: 'reindex-windows' });
  const failed = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error as Error,
    );

  it('still knows its windows after a delay, and sends only the rest', async () => {
    post(25);
    closeGateAfterOne();

    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
    expect(data).toEqual({ channelId: CHANNEL, seq: '15', basis: basis(), tries: '1:0=1' });

    fake.reset();
    expect(await again()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, unchanged: 1 } });
    expect(fake.inputs.flat()).toHaveLength(1);
    expect([...chunks.keys()]).toEqual(['1:0', '11:0']);
  });

  it.each([
    ['deleted', () => remove(3)],
    ['edited', () => edit(3, 'newer')],
  ])('does not send a text that is %s while the job waits for its slot', async (_name, change) => {
    post(5);
    edit(3, 'private words');
    gate.acquire.mockImplementationOnce(() => {
      change();
      return Promise.resolve({ allowed: true, day: 1 });
    });

    expect(await windows('3')).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(fake.requests).toHaveLength(1);
    expect(fake.inputs.flat().join()).not.toContain('private words');
    expect(gate.settle.mock.calls[0]?.[2]).toBeLessThan(0);
  });

  it('sends nothing when the switch goes off after the slot was given', async () => {
    post(5);
    gate.acquire.mockImplementationOnce(() => {
      aiEnabled = () => false;
      return Promise.resolve({ allowed: true, day: 1 });
    });

    expect(await windows('3')).toMatchObject({ outcome: 'DISABLED' });
    expect(fake.requests).toHaveLength(0);
  });

  it('waits while the settings cannot be read, and then goes on', async () => {
    post(25);
    fake.whileOpen = () => {
      settingsFresh = () => false;
    };

    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
    expect(fake.requests).toHaveLength(1);

    fake.reset();
    settingsFresh = () => true;
    expect(await again()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
  });

  it('does not send after a wait for the settings that follows its last read', async () => {
    post(5);
    let reads = 0;
    const { findMany } = prisma.message;
    vi.spyOn(prisma.message, 'findMany').mockImplementation((query) => {
      reads += 1;
      if (reads === 3) snapshotOld = true;
      return findMany(query);
    });

    expect(await failed(windows('3'))).toBeInstanceOf(DelayedError);
    expect(fake.requests).toHaveLength(0);
    expect(await again()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
  });

  it.each([
    ['PUBLIC', true],
    ['PRIVATE', true],
    ['DM', false],
    ['GROUP', false],
    ['gone', false],
  ])('sends text forwarded from a source that is %s: %s', async (type, sent) => {
    post(3);
    sources.set('source', type);
    Object.assign(rows[1]!, {
      bodyText: 'my note',
      forwardedBody: 'words of the source',
      forwardedChannelId: 'source',
    });

    expect(await windows('3')).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    for (const text of [fake.inputs.flat().join(), chunks.get('1:0')!.content]) {
      expect(text).toContain('my note');
      expect(text.includes('words of the source')).toBe(sent);
    }
  });

  it('ends PARTIAL for a refused text, also in a channel without another row', async () => {
    post(5);
    await windows('3');
    edit(3, 'unusable-text');
    fake.answer = { zeroFor: 'unusable-text' };

    expect(await windows('3')).toMatchObject({
      outcome: 'PARTIAL',
      counts: { deleted: 1, refused: 1 },
    });
    expect(chunks.size).toBe(0);
  });

  it('does not send a text for ever that changes under every call, and gets another attempt', async () => {
    post(5);
    fake.whileOpen = () => {
      edit(3, `${SECRET} ${String(fake.requests.length)}`);
    };

    const error = await failed(windows('3'));

    // Not final: the events of those changes may have been dropped while the job waited (UL-388).
    expect(error).toBeInstanceOf(AiIndexUnsettledError);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(error?.message).not.toContain(SECRET);
    expect(fake.requests).toHaveLength(3);
    expect(data).toEqual({ channelId: CHANNEL, seq: '3', basis: basis() });

    fake.reset();
    expect(await again()).toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 1, unsettled: 0 },
    });
  });

  it('counts nothing for a text that was sent once and is deleted while the job waits', async () => {
    post(25);
    closeGateAfterOne();
    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
    expect(data).toMatchObject({ tries: '1:0=1' });
    for (let seq = 1; seq <= 20; seq += 1) remove(seq);

    expect(await again()).toMatchObject({ outcome: 'DONE', counts: { unsettled: 0 } });
  });

  describe('when it waits after a text that changed at every try', () => {
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      post(25);
      fake.whileOpen = () => {
        edit(3, `edit ${String(fake.requests.length)}`);
      };
      let paused = false;
      updateData.mockImplementation((next) => {
        data = next as typeof data;
        if (data.unsettled === '1' && !paused) {
          paused = true;
          vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
        }
        return Promise.resolve();
      });
      expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
      expect(data).toMatchObject({ tries: '1:0=4', unsettled: '1' });
      fake.reset();
    });

    it('no longer counts it when its messages are deleted meanwhile', async () => {
      for (let seq = 1; seq <= 20; seq += 1) remove(seq);

      expect(await again()).toMatchObject({
        outcome: 'DONE',
        counts: { embedded: 1, unsettled: 0 },
      });
      expect([...chunks.keys()]).toEqual(['11:0']);
    });

    it('takes it off the count once, also when the job waits again', async () => {
      for (let seq = 1; seq <= 20; seq += 1) remove(seq);
      gate.acquire
        .mockImplementationOnce(() => {
          edit(23, 'newer');
          return Promise.resolve({ allowed: true, day: 1 });
        })
        .mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1000 });
      expect(await failed(again())).toBeInstanceOf(DelayedError);
      expect(data).toEqual({ channelId: CHANNEL, seq: '15', basis: basis(), tries: '11:0=1' });

      expect(await again()).toMatchObject({ outcome: 'DONE', counts: { unsettled: 0 } });
    });

    it('sends an edit made while it waited with its next attempt, not with this run', async () => {
      // Its event is dropped: this job waits (UL-388).
      edit(3, 'one more edit');

      expect(await failed(again())).toBeInstanceOf(AiIndexUnsettledError);
      expect(fake.inputs.flat().join()).not.toContain('one more edit');
      expect([...chunks.keys()]).toEqual(['11:0']);

      expect(await again()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
      expect(chunks.get('1:0')?.content).toContain('one more edit');
    });
  });

  it('does not pay for a refused text again after a delay, and still ends PARTIAL', async () => {
    post(25);
    edit(3, 'unusable-text');
    fake.answer = { zeroFor: 'unusable-text' };
    closeGateAfterOne();
    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);

    fake.reset();
    expect(await again()).toMatchObject({
      outcome: 'PARTIAL',
      counts: { embedded: 1, refused: 1 },
    });
    expect(fake.inputs.flat()).toHaveLength(1);
    expect(fake.inputs.flat().join()).not.toContain('unusable-text');
  });

  it('forgets tries and refusals after a change of the model, not its windows', async () => {
    post(25);
    edit(3, 'unusable-text');
    fake.answer = { zeroFor: 'unusable-text' };
    closeGateAfterOne();
    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
    expect(data).toMatchObject({ seq: '15', leftOut: '1', tries: '1:0=1' });

    fake.reset();
    expect(await again({ model: 'next' })).toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 2, refused: 0 },
    });
  });

  it('gives its slot back after a slice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    post(25);
    fake.whileOpen = () => {
      vi.setSystemTime(Date.now() + AI_INDEX_SLICE_MS);
    };

    expect(await failed(windows('15', { batchSize: 1 }))).toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(Date.now(), 'token');
    expect(fake.requests).toHaveLength(1);

    expect(await again()).toMatchObject({ outcome: 'DONE', counts: { embedded: 1, unchanged: 1 } });
  });

  it('keeps message text out of its log lines and result', async () => {
    post(5);

    const result = await windows('1');

    const logged = (['log', 'warn', 'error', 'debug', 'verbose'] as const).flatMap(
      (method) => vi.mocked(Logger.prototype[method]).mock.calls,
    );
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([logged, result])).not.toContain(SECRET);
  });
});

// Both jobs on one channel while people send, edit and delete, in front of the job and behind it. The
// seeds are fixed, so a failure names a run that can be repeated.
it('keeps the index in step with a channel that changes all the time', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const BAD = 'unusable-text';
  const seen = { grown: 0, behind: 0, paused: 0, partial: 0, done: 0 };
  for (let seed = 1; seed <= 200; seed += 1) {
    let state = seed * 7919;
    const random = (below: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * below);
    };
    channel = { type: 'PUBLIC', name: 'general', lastSeq: 0n };
    rows = [];
    chunks = new Map();
    data = { channelId: CHANNEL };
    fake.reset();
    fake.answer = seed % 2 === 0 ? { zeroFor: BAD } : {};
    post(1 + random(60));

    // As the transaction of an edit or a deletion: the rows go at once, the windows get a job.
    const queued: string[] = [];
    const change = (seq: number, apply: () => void) => {
      apply();
      for (const [key, { messageIds }] of chunks) {
        if (messageIds.includes(`m${String(seq)}`)) chunks.delete(key);
      }
      queued.push(String(seq));
      if (BigInt(seq) < BigInt(data.cursor ?? '1')) seen.behind += 1;
    };
    let budget = 14;
    const live = () => {
      if (budget === 0 || random(3) > 0) return;
      budget -= 1;
      const target = rows[random(rows.length)]!;
      const seq = Number(target.seq);
      const kind = target.deletedAt === null ? random(5) : 0;
      if (kind <= 1) post(1 + random(20));
      else if (kind === 2) change(seq, () => remove(seq));
      else change(seq, () => edit(seq, `${kind === 3 ? BAD : 'edited'} ${String(random(1e6))}`));
    };
    const current = () =>
      buildChannelChunks(
        'general',
        windowSeqs(channel!.lastSeq, 1n, 1000),
        rows
          .filter(({ deletedAt }) => deletedAt === null)
          .map(({ author, ...row }) => ({ ...row, authorName: author.name })),
        stored('bge-m3'),
      );
    fake.whileOpen = ({ body }) => {
      const texts = new Set(current().map(({ content }) => content));
      expect(
        body.input.filter((text) => !texts.has(text)),
        `old text, seed ${String(seed)}`,
      ).toEqual([]);
      vi.setSystemTime(Date.now() + random(15_000));
      live();
    };
    gate.acquire.mockImplementation(() => {
      live();
      return Promise.resolve(
        random(6) === 0
          ? { allowed: false, reason: 'minute', retryInMs: 5 }
          : { allowed: true, day: 1 },
      );
    });
    updateData.mockImplementation((next) => {
      data = next as typeof data;
      live();
      return Promise.resolve();
    });

    /** Runs a job to its end, however often it waits; undefined when it failed for good. */
    const finish = async (job: string, between: () => Promise<void>) => {
      for (let runs = 0; runs < 300; runs += 1) {
        try {
          return await run({ job, batchSize: 1 + random(6) });
        } catch (error) {
          if (error instanceof UnrecoverableError) return undefined;
          if (error instanceof AiIndexUnsettledError) continue;
          if (!(error instanceof DelayedError)) throw error;
          seen.paused += 1;
        }
        await between();
      }
      throw new Error(`the job never ends, seed ${String(seed)}`);
    };
    const windowsJobs = async () => {
      const own = data;
      for (let seq = queued.shift(); seq !== undefined; seq = queued.shift()) {
        data = { channelId: CHANNEL, seq };
        const result = await finish('reindex-windows', () => Promise.resolve());
        // Such a job is never done with a text that kept changing (UL-388).
        expect(result?.counts?.unsettled ?? 0, `unsettled, seed ${String(seed)}`).toBe(0);
      }
      data = own;
    };

    const before = rows.length;
    const result = await finish('reindex-channel', () =>
      random(2) === 0 ? windowsJobs() : Promise.resolve(),
    );
    const upTo = BigInt(result?.upToSeq ?? '0');
    await windowsJobs();
    if (rows.length > before) seen.grown += 1;
    if (result === undefined || result.counts?.unsettled !== 0) continue;
    seen[result.outcome === 'DONE' ? 'done' : 'partial'] += 1;

    // Every window the job could finish has exactly its current rows, but for the refused ones.
    const full = ({ windowSeq }: { windowSeq: bigint }) => windowEnd(windowSeq) <= upTo;
    const wanted = current().filter(({ content }) => seed % 2 === 1 || !content.includes(BAD));
    expect(
      [...chunks.values()]
        .filter(full)
        .map(({ contentHash }) => contentHash)
        .sort(),
      `rows, seed ${String(seed)}`,
    ).toEqual(
      wanted
        .filter(full)
        .map(({ contentHash }) => contentHash)
        .sort(),
    );
    // And no message up to `upToSeq` is missing from the last one.
    const held = new Set([...chunks.values()].flatMap(({ messageIds }) => messageIds));
    const missing = wanted
      .flatMap(({ messageIds }) => messageIds)
      .filter((id) => BigInt(id.slice(1)) <= upTo && !held.has(id));
    if (seed % 2 === 1) expect(missing, `missing, seed ${String(seed)}`).toEqual([]);
  }
  // The runs above did meet what they are for.
  for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(10);
}, 60_000);

it('lets a job stall more than once before BullMQ fails it unrun (UL-388)', () => {
  // What @nestjs/bullmq passes to the Worker.
  expect(Reflect.getMetadata('bullmq:worker_metadata', AiIndexProcessor)).toMatchObject({
    maxStalledCount: 3,
  });
});

it('gives the outbox routes the priorities of their work', () => {
  expect(OUTBOX_EVENTS['ai.index.channel'].options?.priority).toBe(AI_PRIORITY.BULK);
  expect(OUTBOX_EVENTS['ai.index.windows'].options?.priority).toBe(AI_PRIORITY.BACKGROUND);
});
