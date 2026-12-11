// UL-256: the outbox on real Postgres and Redis. A row commits or rolls back with the change it
// follows; the relay turns each row into exactly one job (jobId = outbox id), whether it runs again
// after a failure or two relays (two workers) run at once; the worker relays within seconds.
import { getQueueToken } from '@nestjs/bullmq';
import type { ModuleRef } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OutboxRelayService } from '../../src/core/outbox/outbox-relay.service.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkerModule } from '../../src/worker.module.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: [] });

const payload = (n: number) => ({
  requestedBy: `writer-${String(n)}`,
  requestedAt: new Date().toISOString(),
});

let queue: Queue;
let repository: OutboxRepository;
let outbox: OutboxService;
const workers: TestingModule[] = [];

/** A relay as the worker has it, with its own lookup of the debug.ping queue. */
function relayService(): OutboxRelayService {
  const moduleRef = {
    get: (token: string) => {
      expect(token).toBe(getQueueToken(QUEUES.debugPing));
      return queue;
    },
  } as unknown as ModuleRef;
  return new OutboxRelayService(repository, moduleRef);
}

/** Renames the seeded user and adds an outbox event in the same transaction. */
function changeWithEvent(n: number, fail = false) {
  return stand.prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: DEFAULT_AUTHOR_ID }, data: { name: `name-${String(n)}` } });
    const row = await outbox.add(tx, 'debug.ping', payload(n));
    if (fail) throw new Error('rolled back on purpose');
    return row;
  });
}

const unprocessed = () => stand.prisma.outbox.count({ where: { processedAt: null } });
const jobCount = () => queue.getJobCountByTypes('waiting', 'active', 'completed', 'delayed');

beforeEach(() => {
  queue = new Queue(QUEUES.debugPing, { connection: { url: process.env.REDIS_URL! } });
  repository = new OutboxRepository(stand.prisma as unknown as PrismaService);
  outbox = new OutboxService(repository);
});

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  await queue.close();
});

describe('outbox', () => {
  it('leaves no row and no job when the transaction rolls back', async () => {
    await expect(changeWithEvent(1, true)).rejects.toThrow('rolled back on purpose');

    expect(await stand.prisma.outbox.count()).toBe(0);
    expect(await relayService().relay()).toBe(0);
    expect(await jobCount()).toBe(0);
  });

  it('relays a committed row once: jobId is the outbox id, processed_at is set', async () => {
    const { id } = await changeWithEvent(1);

    expect(await relayService().relay()).toBe(1);
    const job = await queue.getJob(id);
    expect(job?.name).toBe('ping');
    expect(job?.data).toMatchObject({ requestedBy: 'writer-1' });
    expect(
      (await stand.prisma.outbox.findUniqueOrThrow({ where: { id } })).processedAt,
    ).not.toBeNull();

    // A second run finds nothing to do.
    expect(await relayService().relay()).toBe(0);
    expect(await jobCount()).toBe(1);
  });

  it('gives one job when a relay fails after adding the job and the next run adds it again', async () => {
    const { id } = await changeWithEvent(1);
    const relay = relayService();

    // The first run adds the job, then dies before marking the row: the transaction rolls back.
    await expect(
      repository.relayBatch(['debug.ping'], 100, async (rows) => {
        await queue.add('ping', rows[0]!.payload, { jobId: rows[0]!.id });
        throw new Error('relay crashed');
      }),
    ).rejects.toThrow('relay crashed');
    expect(await unprocessed()).toBe(1);

    expect(await relay.relay()).toBe(1);
    expect(await unprocessed()).toBe(0);
    expect(await jobCount()).toBe(1);
    expect(await queue.getJob(id)).toBeDefined();
  });

  it('relays every row exactly once when two relays run at the same time', async () => {
    const rows = 250;
    await stand.prisma.$transaction(async (tx) => {
      for (let n = 0; n < rows; n += 1) await outbox.add(tx, 'debug.ping', payload(n));
    });

    const [a, b] = await Promise.all([relayService().relay(), relayService().relay()]);

    expect(a + b).toBe(rows);
    expect(await unprocessed()).toBe(0);
    expect(await jobCount()).toBe(rows);
  });

  it('leaves rows of a type it does not know for a release that knows it', async () => {
    await stand.prisma.outbox.create({ data: { type: 'future.event', payload: {} } });
    expect(await relayService().relay()).toBe(0);
    expect(await unprocessed()).toBe(1);
  });

  it(
    'is relayed and processed by the worker within seconds of the commit',
    { timeout: 20_000 },
    async () => {
      const worker = await Test.createTestingModule({ imports: [WorkerModule] })
        .overrideProvider(INSTANCE_ID)
        .useValue('test-worker-outbox')
        .compile();
      workers.push(worker);
      // init runs onModuleInit (the processors start) and onApplicationBootstrap (the relay
      // scheduler is upserted).
      await worker.init();

      const { id } = await changeWithEvent(1);

      await expect.poll(() => queue.getJobState(id), WAIT).toBe('completed');
      expect((await queue.getJob(id))?.returnvalue).toEqual({ processedBy: 'test-worker-outbox' });
    },
  );
});
