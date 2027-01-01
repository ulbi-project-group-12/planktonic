// UL-388: a message that is sent or edited gets into the AI search index by itself, and changes next
// to each other share one job. Real Postgres, Redis and BullMQ, a fake embeddings server. A job waits
// 30 s before it runs; `runWaiting` wakes it instead.
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { ModuleRef } from '@nestjs/core';
import { Queue, Worker, type WorkerOptions } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { OutboxRelayService } from '../../src/core/outbox/outbox-relay.service.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelWindowsHandler } from '../../src/modules/ai/index/channel-windows.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { createChannel, patchMessage, postMessage } from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const fake = new FakeEmbeddings();
const SECRET = 'int-message-text-ul388-1b7e';
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;
/** What @nestjs/bullmq gives the Worker of the processor. */
const OPTIONS = Reflect.getMetadata('bullmq:worker_metadata', AiIndexProcessor) as WorkerOptions;

let connection: { url: string };
let queue: Queue;
let gate: ProviderGate;
let settings: { 'ai.enabled': boolean };
/** Runs once, after a job has done its work or failed and before BullMQ ends it. */
let atTheEnd: (() => Promise<void>) | undefined;
const workers: Worker[] = [];

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  settings = { 'ai.enabled': true };
  atTheEnd = undefined;
  const url = app().get(ConfigService).getOrThrow<string>('REDIS_URL');
  connection = { url };
  queue = new Queue(QUEUES.aiIndex, { connection });
  // A window no real minute boundary can cross.
  gate = new ProviderGate(url, settingsStub(), { windowMs: 10_000_000_000_000 });
});
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  await queue.close();
  gate.onApplicationShutdown();
});

function startWorker(): void {
  const embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'int-test-key',
      model: 'fake-embed',
      batchSize: 10,
      limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 1 },
    },
    gate,
  );
  const processor = new AiIndexProcessor(
    [new ChannelWindowsHandler(new AiChunkRepository(prisma()), embedder)],
    embedder,
    settingsStub(settings),
    new MetricsService(),
    gate,
  );
  const worker = new Worker<Record<string, string>>(
    QUEUES.aiIndex,
    async (job, token) => {
      try {
        return await processor.process(job, token);
      } finally {
        const change = atTheEnd;
        atTheEnd = undefined;
        await change?.();
      }
    },
    { ...OPTIONS, connection },
  );
  workers.push(worker);
}

/** Moves the events to the queue, as the worker does every 2 s; returns how many there were. */
function relay(): Promise<number> {
  const moduleRef = {
    get: (token: string) => {
      expect(token).toBe(getQueueToken(QUEUES.aiIndex));
      return queue;
    },
  } as unknown as ModuleRef;
  return new OutboxRelayService(new OutboxRepository(prisma()), moduleRef).relay();
}

const idle = () =>
  expect.poll(() => queue.getJobCountByTypes('waiting', 'prioritized', 'active'), WAIT).toBe(0);

/** Runs the jobs that wait now. One that they leave behind waits again, for the next call. */
async function runWaiting(): Promise<void> {
  for (const job of await queue.getDelayed()) await job.promote();
  await idle();
}

async function post(channelId: string, body: string): Promise<string> {
  const response = await postMessage(app(), channelId, body);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function edit(channelId: string, id: string, body: string, version: number): Promise<void> {
  expect((await patchMessage(app(), channelId, id, body, version)).status).toBe(200);
}

const contents = async () =>
  (await stand.prisma.aiChunk.findMany({ orderBy: { windowSeq: 'asc' } })).map(
    ({ content }) => content,
  );

/** A channel with one message that is in the index; the queue is empty and nothing is counted. */
async function indexed(): Promise<{ channelId: string; id: string }> {
  const channelId = await createChannel(stand.prisma);
  const id = await post(channelId, 'as sent');
  await relay();
  await runWaiting();
  expect(await contents()).toEqual([expect.stringContaining('\nas sent')]);
  fake.reset();
  return { channelId, id };
}

describe('a new message', () => {
  it(
    'gets into the index without a command, in one job with its neighbours',
    async () => {
      startWorker();
      const channelId = await createChannel(stand.prisma);
      for (const n of [1, 2, 3]) await post(channelId, `${SECRET} ${String(n)}.`);

      expect(await relay()).toBe(3);

      const [job, ...more] = await queue.getDelayed();
      expect(more).toEqual([]);
      expect(job).toMatchObject({ data: { channelId, seq: '1' }, delay: 30_000 });
      expect(fake.requests).toHaveLength(0);

      await runWaiting();

      expect(fake.requests).toHaveLength(1);
      const [content] = await contents();
      for (const n of [1, 2, 3]) expect(content).toContain(`${SECRET} ${String(n)}.`);
      // The dropped rows are not relayed again, and the job did all the work.
      expect(await relay()).toBe(0);
      expect(await queue.getDelayedCount()).toBe(0);
      const done = await queue.getJob(job!.id!);
      expect(done?.returnvalue).toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });
      expect(JSON.stringify(done?.asJSON())).not.toContain(SECRET);
    },
    caseTimeout(1),
  );

  it('gets a job of its own in the next block of ten and in another channel', async () => {
    const channelId = await createChannel(stand.prisma);
    for (let n = 1; n <= 11; n += 1) await post(channelId, String(n));
    await post(await createChannel(stand.prisma), 'elsewhere');

    expect(await relay()).toBe(12);

    const jobs = await queue.getDelayed();
    expect(jobs.map(({ data }) => (data as { seq: string }).seq).sort()).toEqual(['1', '1', '11']);
  });
});

describe('an edit', () => {
  it(
    'made twice in a row costs one call, for the last text',
    async () => {
      startWorker();
      const { channelId, id } = await indexed();

      await edit(channelId, id, 'first edit', 1);
      await relay();
      await edit(channelId, id, 'second edit', 2);
      await relay();
      expect(await queue.getDelayedCount()).toBe(1);
      await runWaiting();

      expect(fake.inputs).toEqual([[expect.stringContaining('\nsecond edit')]]);
      expect(await contents()).toEqual([expect.stringContaining('\nsecond edit')]);
      expect(await queue.getDelayedCount()).toBe(0);
    },
    caseTimeout(2),
  );

  it(
    'to the same text costs no call',
    async () => {
      startWorker();
      const { channelId, id } = await indexed();

      await edit(channelId, id, 'as sent', 1);
      expect(await relay()).toBe(1);
      await runWaiting();

      expect(await queue.getCompletedCount()).toBe(2);
      expect(fake.requests).toHaveLength(0);
      expect(await contents()).toHaveLength(1);
    },
    caseTimeout(2),
  );
});

describe('a change that comes while the job of its block', () => {
  it.each([
    ['has done its work', undefined],
    ['fails for good', { status: 401 }],
  ])(
    '%s gets one more job after it',
    async (_name, failure) => {
      startWorker();
      const { channelId, id } = await indexed();
      await edit(channelId, id, 'first edit', 1);
      await relay();
      if (failure) fake.failures = [failure];
      atTheEnd = async () => {
        await edit(channelId, id, 'late edit', 2);
        await post(channelId, 'late message');
        // The job is active: BullMQ keeps the last of the two for later.
        expect(await relay()).toBe(2);
        expect(await queue.getActiveCount()).toBe(1);
        expect(await queue.getDelayedCount()).toBe(0);
      };

      await runWaiting();

      expect(await queue.getFailedCount()).toBe(failure ? 1 : 0);
      const [next, ...more] = await queue.getDelayed();
      expect(more).toEqual([]);
      expect(next).toMatchObject({ name: 'reindex-windows', delay: 30_000 });
      expect(next?.opts).toMatchObject({ attempts: 8, priority: 10 });

      await runWaiting();

      expect(await contents()).toEqual([expect.stringMatching(/\nlate edit\n[^]*\nlate message$/)]);
      expect(await queue.getDelayedCount()).toBe(0);
    },
    caseTimeout(3),
  );

  it.each([
    ['waits to be tried again', 1],
    ['waits for the provider gate', 0],
  ])(
    '%s goes with that job',
    async (_name, attemptsMade) => {
      startWorker();
      const { channelId, id } = await indexed();
      await edit(channelId, id, 'first edit', 1);
      await relay();
      if (attemptsMade === 1) fake.failures = [{ status: 500 }];
      else {
        vi.spyOn(gate, 'acquire').mockResolvedValueOnce({
          allowed: false,
          reason: 'minute',
          retryInMs: 600_000,
        });
      }
      await runWaiting();
      const [waiting] = await queue.getDelayed();
      expect(waiting?.attemptsMade).toBe(attemptsMade);

      await edit(channelId, id, 'second edit', 2);
      expect(await relay()).toBe(1);
      expect((await queue.getDelayed()).map((job) => job.id)).toEqual([waiting?.id]);
      await runWaiting();

      expect(await contents()).toEqual([expect.stringContaining('\nsecond edit')]);
      expect(await queue.getDelayedCount()).toBe(0);
    },
    caseTimeout(3),
  );

  it(
    'stalled twice goes with that job, which is still run',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const id = await post(channelId, 'as sent');
      await relay();
      const [job] = await queue.getDelayed();
      await job!.promote();
      // A worker that takes the job and dies: its lock runs out, and the check puts the job back.
      const dying = new Worker(QUEUES.aiIndex, null, {
        ...OPTIONS,
        connection,
        autorun: false,
        lockDuration: 100,
        stalledInterval: 100,
      });
      workers.push(dying);
      for (const stalls of [1, 2]) {
        const taken = await dying.getNextJob(`dying-${String(stalls)}`, { block: false });
        expect(taken.id).toBe(job!.id);
        if (stalls === 1) await dying.startStalledCheckTimer();
        await expect.poll(() => queue.getWaitingCount(), WAIT).toBe(1);
      }
      await dying.close();
      expect((await queue.getJob(job!.id!))?.stalledCounter).toBe(2);

      await edit(channelId, id, 'edited', 1);
      await relay();
      expect(await queue.getDelayedCount()).toBe(0);
      startWorker();
      await idle();

      expect(await queue.getFailedCount()).toBe(0);
      expect(await contents()).toEqual([expect.stringContaining('\nedited')]);
    },
    caseTimeout(3),
  );
});

it(
  'a change after a job that found AI switched off gets a job of its own',
  async () => {
    startWorker();
    const channelId = await createChannel(stand.prisma);
    const id = await post(channelId, 'as sent');
    await relay();
    settings['ai.enabled'] = false;
    await runWaiting();
    expect(fake.requests).toHaveLength(0);

    settings['ai.enabled'] = true;
    await edit(channelId, id, 'edited', 1);
    await relay();
    await runWaiting();

    expect(await contents()).toEqual([expect.stringContaining('\nedited')]);
  },
  caseTimeout(2),
);
