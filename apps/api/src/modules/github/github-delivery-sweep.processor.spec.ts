// UL-1024: which PENDING deliveries the sweep queues again, over an in-memory table and queue that
// answer as the real ones do. The real ones are in test/integration/github-deliveries.int-spec.ts.
import { Logger } from '@nestjs/common';
import { ErrorCode, type Queue } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubDeliveryRepository, WaitingDelivery } from './github-delivery.repository.js';
import {
  GITHUB_DELIVERY_MAX_ATTEMPTS,
  GITHUB_DELIVERY_SWEEP_EVERY_MS,
  GITHUB_DELIVERY_SWEEP_GRACE_MS,
  GITHUB_DELIVERY_SWEEP_MAX_QUEUED,
  GITHUB_DELIVERY_SWEEP_PAGE,
  GithubDeliverySweepProcessor,
} from './github-delivery-sweep.processor.js';
import type { GithubWebhookJob } from './github-delivery.service.js';
import { GITHUB_EVENT_STEPS } from './github-events.js';

interface Row {
  status: 'PENDING' | 'DONE' | 'FAILED';
  attempts: number;
  lastError?: string;
}
type State = 'waiting' | 'active' | 'delayed' | 'failed' | 'completed' | 'unknown';

const NOW = new Date('2027-01-02T12:00:00.000Z');
let rows: Map<string, Row>;
let jobs: Map<string, { state: State; data: object }>;
let sweep: GithubDeliverySweepProcessor;
const upsertJobScheduler = vi.fn(() => Promise.resolve());

const deliveries = {
  listPending: vi.fn((_before: Date, limit: number, after?: WaitingDelivery) =>
    Promise.resolve(
      [...rows]
        .filter(([id, { status }]) => status === 'PENDING' && id > (after?.deliveryId ?? ''))
        .slice(0, limit)
        .map(([deliveryId]) => ({ deliveryId, event: 'pull_request', receivedAt: NOW })),
    ),
  ),
  pendingAttempts: (id: string) => {
    const row = rows.get(id);
    return Promise.resolve(row?.status === 'PENDING' ? row.attempts : null);
  },
  countRequeue: (id: string) => {
    rows.get(id)!.attempts += 1;
    return Promise.resolve();
  },
  giveUp: (id: string, attempts: number, lastError: string) => {
    const row = rows.get(id)!;
    if (row.status !== 'PENDING' || row.attempts !== attempts) return Promise.resolve(false);
    Object.assign(row, { status: 'FAILED', lastError });
    return Promise.resolve(true);
  },
};
const queue = {
  add: vi.fn((_name: string, data: object, { jobId }: { jobId: string }) => {
    if (!jobs.has(jobId)) jobs.set(jobId, { state: 'waiting', data });
    return Promise.resolve();
  }),
  getJobState: vi.fn((id: string) => Promise.resolve(jobs.get(id)?.state ?? 'unknown')),
  getJob: (id: string) => {
    const job = jobs.get(id);
    return Promise.resolve(
      job && {
        data: job.data,
        remove: () => Promise.resolve(jobs.delete(id)),
        retry: (state: State) => {
          if (job.state !== state) {
            return Promise.reject(
              Object.assign(new Error('moved'), { code: ErrorCode.JobNotInState }),
            );
          }
          job.state = 'waiting';
          return Promise.resolve();
        },
      },
    );
  },
};

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  vi.clearAllMocks();
  rows = new Map([['a', { status: 'PENDING', attempts: 0 }]]);
  jobs = new Map();
  sweep = new GithubDeliverySweepProcessor(
    deliveries as unknown as GithubDeliveryRepository,
    queue as unknown as Queue<GithubWebhookJob>,
    { upsertJobScheduler } as unknown as Queue,
  );
});

describe('GithubDeliverySweepProcessor (UL-1024)', () => {
  it('runs every five minutes under one id, and asks for what is older than ten', async () => {
    sweep.onApplicationBootstrap();
    sweep.onModuleDestroy();
    expect(upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'github-delivery-sweep',
      { every: GITHUB_DELIVERY_SWEEP_EVERY_MS },
      { name: 'sweep' },
    );
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await sweep.process();
    vi.useRealTimers();
    const before = new Date(NOW.getTime() - GITHUB_DELIVERY_SWEEP_GRACE_MS);
    expect(deliveries.listPending).toHaveBeenCalledExactlyOnceWith(
      before,
      GITHUB_DELIVERY_SWEEP_PAGE,
      undefined,
    );
  });

  it('queues a delivery without a job once, also with two sweeps at the same moment', async () => {
    await Promise.all([sweep.process(), sweep.process()]);
    expect([...jobs]).toEqual([
      [
        'gh-a',
        {
          state: 'waiting',
          data: { deliveryId: 'a', event: 'pull_request', steps: GITHUB_EVENT_STEPS },
        },
      ],
    ]);
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 0 });
  });

  it.each(['waiting', 'active', 'delayed'] as const)('leaves a %s job alone', async (state) => {
    rows.get('a')!.attempts = GITHUB_DELIVERY_MAX_ATTEMPTS;
    jobs.set('gh-a', { state, data: {} });
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 0 });
    expect(jobs.get('gh-a')?.state).toBe(state);
    expect(rows.get('a')?.status).toBe('PENDING');
  });

  it.each(['failed', 'completed'] as const)('puts a %s job back as it was', async (state) => {
    jobs.set('gh-a', { state, data: { steps: 99 } });
    await expect(sweep.process()).resolves.toEqual({ requeued: 1, failed: 0 });
    expect(jobs.get('gh-a')).toEqual({ state: 'waiting', data: { steps: 99 } });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('replaces the data of a job that no list holds, and keeps its steps', async () => {
    jobs.set('gh-a', { state: 'unknown', data: { steps: 99 } });
    await expect(sweep.process()).resolves.toEqual({ requeued: 1, failed: 0 });
    expect(jobs.get('gh-a')).toMatchObject({ state: 'waiting', data: { steps: 99 } });
  });

  it('does not touch a job that somebody moved since its state was read', async () => {
    jobs.set('gh-a', { state: 'active', data: {} });
    queue.getJobState.mockResolvedValueOnce('failed');
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 0 });
    expect(rows.get('a')?.attempts).toBe(0);
    jobs.set('gh-a', { state: 'waiting', data: {} });
    queue.getJobState.mockResolvedValueOnce('unknown');
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 0 });
    expect(jobs.get('gh-a')?.state).toBe('waiting');
  });

  it('leaves a delivery that was settled since the list was read', async () => {
    queue.getJobState.mockImplementationOnce(() => {
      rows.get('a')!.status = 'DONE';
      return Promise.resolve('completed');
    });
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 0 });
    expect(jobs.size).toBe(0);
  });

  it('gives a delivery up after its attempts', async () => {
    for (let run = 0; run < GITHUB_DELIVERY_MAX_ATTEMPTS; run += 1) {
      await expect(sweep.process()).resolves.toEqual({ requeued: 1, failed: 0 });
      // Lost again before a worker counted anything.
      jobs.clear();
    }
    await expect(sweep.process()).resolves.toEqual({ requeued: 0, failed: 1 });
    expect(rows.get('a')).toMatchObject({
      status: 'FAILED',
      lastError: 'Given up: not settled after 15 attempts',
    });
    expect(jobs.size).toBe(0);
  });

  it('finds a lost one behind a page of live ones, and has a limit for one run', async () => {
    const id = (index: number) => `d${String(index).padStart(4, '0')}`;
    rows = new Map(
      Array.from({ length: GITHUB_DELIVERY_SWEEP_PAGE + 1 }, (_, index) => [
        id(index),
        { status: 'PENDING', attempts: 0 },
      ]),
    );
    for (let index = 0; index < GITHUB_DELIVERY_SWEEP_PAGE; index += 1) {
      jobs.set(`gh-${id(index)}`, { state: 'delayed', data: {} });
    }
    await expect(sweep.process()).resolves.toEqual({ requeued: 1, failed: 0 });

    jobs.clear();
    for (let index = 0; index < GITHUB_DELIVERY_SWEEP_MAX_QUEUED + 1; index += 1) {
      rows.set(id(index), { status: 'PENDING', attempts: 0 });
    }
    await expect(sweep.process()).resolves.toEqual({
      requeued: GITHUB_DELIVERY_SWEEP_MAX_QUEUED,
      failed: 0,
    });
  });
});
