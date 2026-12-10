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
  it('changes when jobs are enqueued', async () => {
    const metrics = await workerMetrics();
    const queue = stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.debugPing));

    const before = await metrics.metrics();
    expect(sample(before, QUEUES.debugPing, 'waiting')).toBe(0);
    expect(sample(before, QUEUES.debugPing, 'delayed')).toBe(0);

    await queue.add('ping', { requestedBy: 'test', requestedAt: new Date().toISOString() });
    await queue.add(
      'ping',
      { requestedBy: 'test', requestedAt: new Date().toISOString() },
      { delay: 60_000 },
    );

    const after = await metrics.metrics();
    expect(sample(after, QUEUES.debugPing, 'waiting')).toBe(1);
    expect(sample(after, QUEUES.debugPing, 'delayed')).toBe(1);
    expect(sample(after, QUEUES.debugPing, 'active')).toBe(0);
    expect(sample(after, QUEUES.debugPing, 'failed')).toBe(0);
  });

  it('is not reported by the api', async () => {
    const text = await stand.apps[0]!.get(MetricsService).metrics();
    expect(text).not.toContain('bullmq_queue_jobs');
  });
});
