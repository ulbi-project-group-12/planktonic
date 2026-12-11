// UL-254: a job the api enqueues is processed by the worker, and only by the worker. The api app
// and a WorkerModule context run in this process on the stand's Redis, as the two containers do.
// Run with `pnpm test:integration`.
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { queueConnection } from '../../src/core/queue/queue-connection.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { disconnectWhenCloseFails } from '../../src/core/queue/queue-shutdown.js';
import type {
  DebugPingQueued,
  DebugPingResult,
} from '../../src/modules/queue-debug/queue-debug.service.js';
import { WorkerModule } from '../../src/worker.module.js';
import { openLink } from './support/network.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });
const workers: TestingModule[] = [];

/** The worker process: WorkerModule as worker.ts starts it, minus the pino logger. */
async function startWorker(instanceId: string): Promise<TestingModule> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue(instanceId)
    .compile();
  workers.push(moduleRef);
  // onModuleInit: @nestjs/bullmq starts one BullMQ Worker per processor.
  await moduleRef.init();
  return moduleRef;
}

async function enqueuePing(): Promise<DebugPingQueued> {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api/debug/queue/ping`, {
    method: 'POST',
  });
  expect(response.status).toBe(202);
  return (await response.json()) as DebugPingQueued;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

afterEach(async () => {
  vi.restoreAllMocks();
  for (const worker of workers.splice(0)) await worker.close();
});

describe('worker queue (debug.ping)', () => {
  it('leaves the job waiting while no worker runs, then the worker processes it and logs it', async () => {
    const api = stand.apps[0]!;
    const queue = api.get<Queue<unknown, DebugPingResult>>(getQueueToken(QUEUES.debugPing));
    const logged = vi.spyOn(Logger.prototype, 'log');

    const { jobId, requestedBy } = await enqueuePing();
    expect(requestedBy).toBe('test-api-1');

    // The api has the queue but no Worker: the job waits in Redis for a worker to start.
    await sleep(500);
    expect(await queue.getJobState(jobId)).toBe('waiting');

    await startWorker('test-worker-1');
    await expect.poll(() => queue.getJobState(jobId), WAIT).toBe('completed');

    const job = await queue.getJob(jobId);
    expect(job?.returnvalue).toEqual({ processedBy: 'test-worker-1' });
    expect(logged).toHaveBeenCalledWith(
      `Processed ${QUEUES.debugPing} job ${jobId} from test-api-1 on test-worker-1`,
    );
  });

  it('processes a job enqueued while the worker runs', async () => {
    const queue = stand.apps[0]!.get<Queue<unknown, DebugPingResult>>(
      getQueueToken(QUEUES.debugPing),
    );
    await startWorker('test-worker-2');

    const { jobId } = await enqueuePing();

    await expect.poll(() => queue.getJobState(jobId), WAIT).toBe('completed');
    expect((await queue.getJob(jobId))?.returnvalue).toEqual({ processedBy: 'test-worker-2' });
  });
});

describe('api queue shutdown after Redis is lost', () => {
  /**
   * REDIS_URL with only its host and port swapped for the link's: the scheme, credentials and
   * database stay as the stand has them, so a Redis with a password is reached the same way.
   */
  function throughLink(link: { url: string }): string {
    const url = new URL(process.env.REDIS_URL!);
    const proxy = new URL(link.url);
    url.hostname = proxy.hostname;
    url.port = proxy.port;
    return url.toString();
  }

  /** An api-side queue (offline queue off) that reaches Redis through a link the test cuts. */
  async function queueBehindLink(name: string) {
    const redis = new URL(process.env.REDIS_URL!);
    const link = await openLink(`http://${redis.hostname}:${redis.port || '6379'}`);
    const queue = new Queue(name, {
      connection: queueConnection(throughLink(link), 'producer', 'api:test:bullmq'),
    });
    queue.on('error', () => {});
    await queue.add('x', {});
    const client = await queue.getBackend().client;
    link.drop();
    await expect.poll(() => client.status, WAIT).not.toBe('ready');
    return { link, queue, client };
  }

  it('fails to close in plain BullMQ: QUIT cannot be written and is not queued', async () => {
    const { link, queue, client } = await queueBehindLink('test.shutdown-plain');
    try {
      await expect(queue.close()).rejects.toThrow(/enableOfflineQueue/);
    } finally {
      client.disconnect();
      await link.close();
    }
  });

  it(
    'closes without an error and stops reconnecting',
    async () => {
      const { link, queue, client } = await queueBehindLink('test.shutdown');
      const failures: unknown[] = [];
      disconnectWhenCloseFails(queue, (error) => failures.push(error));
      try {
        await expect(queue.close()).resolves.toBeUndefined();
        expect(failures).toHaveLength(1);

        // Redis is reachable again, yet the closed client never comes back: no retry is left.
        let attempts = 0;
        client.on('reconnecting', () => (attempts += 1));
        link.restore();
        await sleep(2_500);
        expect(attempts).toBe(0);
        expect(client.status).not.toBe('ready');
      } finally {
        await link.close();
      }
    },
    caseTimeout(2),
  );
});
