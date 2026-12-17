// UL-258: the worker's bullmq_queue_jobs follows the queues on the stand's Redis: a job the api
// enqueues shows up under its queue and state, and the api itself reports no queue series.
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { WorkerModule } from '../../src/worker.module.js';
import { caseTimeout } from './support/wait.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'] });
const workers: TestingModule[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
});

/** The worker's module without starting its processors: the jobs stay where the test puts them. */
async function workerMetrics(): Promise<MetricsService> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue('test-worker-metrics')
    .compile();
  workers.push(moduleRef);
  return moduleRef.get(MetricsService);
}

function sample(text: string, queue: string, state: string): number | undefined {
  const line = text
    .split('\n')
    .find((l) => l.startsWith(`bullmq_queue_jobs{queue="${queue}",state="${state}"} `));
  return line === undefined ? undefined : Number(line.split(' ').at(-1));
}

describe('bullmq_queue_jobs (worker)', () => {
  it(
    'changes when jobs are enqueued',
    async () => {
      const metrics = await workerMetrics();
      const queue = stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.debugPing));

      // Polled: a scrape whose Redis read fails carries no queue series (QueueMetrics), so one
      // made while the worker's queue connection is still coming up reads as missing, not 0.
      const counts = async (): Promise<Record<string, number | undefined>> => {
        const text = await metrics.metrics();
        return Object.fromEntries(
          ['waiting', 'delayed', 'active', 'failed'].map((state) => [
            state,
            sample(text, QUEUES.debugPing, state),
          ]),
        );
      };
      await expect
        .poll(counts, { timeout: 10_000 })
        .toEqual({ waiting: 0, delayed: 0, active: 0, failed: 0 });

      await queue.add('ping', { requestedBy: 'test', requestedAt: new Date().toISOString() });
      await queue.add(
        'ping',
        { requestedBy: 'test', requestedAt: new Date().toISOString() },
        { delay: 60_000 },
      );

      await expect
        .poll(counts, { timeout: 10_000 })
        .toEqual({ waiting: 1, delayed: 1, active: 0, failed: 0 });
    },
    caseTimeout(2),
  );

  it('is not reported by the api', async () => {
    const text = await stand.apps[0]!.get(MetricsService).metrics();
    expect(text).not.toContain('bullmq_queue_jobs');
  });
});
