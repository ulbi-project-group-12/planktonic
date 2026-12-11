import { getQueueToken } from '@nestjs/bullmq';
import type { ModuleRef } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../metrics/metrics.service.js';
import { QUEUE_METRICS_TIMEOUT_MS, QueueMetrics } from './queue-metrics.js';
import { QUEUES } from './queue-names.js';

function setup(getJobCounts: (...states: string[]) => Promise<Record<string, number>>) {
  const queue = { getJobCounts: vi.fn(getJobCounts) };
  const get = vi.fn(() => queue);
  const metrics = new MetricsService();
  new QueueMetrics(metrics, { get } as unknown as ModuleRef);
  return { get, metrics, queue };
}

async function series(metrics: MetricsService) {
  const metric = await metrics.registry.getSingleMetric('bullmq_queue_jobs')?.get();
  return metric?.values ?? [];
}

afterEach(() => {
  vi.useRealTimers();
});

describe('bullmq_queue_jobs', () => {
  it('reports every queue in the four states, read at scrape time', async () => {
    const { get, metrics, queue } = setup(() =>
      Promise.resolve({ waiting: 3, active: 1, failed: 2, delayed: 0 }),
    );

    expect(await series(metrics)).toEqual(
      Object.values(QUEUES).flatMap((name) => [
        { labels: { queue: name, state: 'waiting' }, value: 3 },
        { labels: { queue: name, state: 'active' }, value: 1 },
        { labels: { queue: name, state: 'failed' }, value: 2 },
        { labels: { queue: name, state: 'delayed' }, value: 0 },
      ]),
    );
    for (const name of Object.values(QUEUES)) {
      expect(get).toHaveBeenCalledWith(getQueueToken(name), { strict: false });
    }
    expect(queue.getJobCounts).toHaveBeenCalledWith('waiting', 'active', 'failed', 'delayed');
  });

  it('looks the queues up at scrape time, not while Nest builds the module', async () => {
    // ModuleRef.get answers null for a provider Nest has not created yet (the worker's module
    // under construction); the queue exists by the time anyone scrapes.
    const queue = { getJobCounts: vi.fn(() => Promise.resolve({ waiting: 1 })) };
    const get = vi.fn((): typeof queue | null => null);
    const metrics = new MetricsService();
    new QueueMetrics(metrics, { get } as unknown as ModuleRef);
    get.mockImplementation(() => queue);

    expect((await series(metrics))[0]).toMatchObject({ value: 1 });
  });

  it('follows the queue between scrapes', async () => {
    let waiting = 0;
    const { metrics } = setup(() => Promise.resolve({ waiting }));
    expect((await series(metrics))[0]).toMatchObject({ value: 0 });
    waiting = 5;
    expect((await series(metrics))[0]).toMatchObject({ value: 5 });
  });

  it('is in the exposition text', async () => {
    const { metrics } = setup(() => Promise.resolve({ waiting: 2 }));
    expect(await metrics.metrics()).toContain(
      `bullmq_queue_jobs{queue="${QUEUES.debugPing}",state="waiting"} 2`,
    );
  });

  it('reports no series when Redis fails, instead of the last counts', async () => {
    let fail = false;
    const { metrics } = setup(() =>
      fail ? Promise.reject(new Error('down')) : Promise.resolve({ waiting: 4 }),
    );
    expect(await series(metrics)).not.toEqual([]);
    fail = true;
    expect(await series(metrics)).toEqual([]);
  });

  it('gives up on a Redis that does not answer, within the timeout', async () => {
    vi.useFakeTimers();
    const { metrics } = setup(() => new Promise(() => {}));
    const scrape = series(metrics);
    await vi.advanceTimersByTimeAsync(QUEUE_METRICS_TIMEOUT_MS);
    expect(await scrape).toEqual([]);
  });
});
