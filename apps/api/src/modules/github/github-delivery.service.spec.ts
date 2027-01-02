// UL-318: the intake rules over an in-memory table (behind the real repository) and queue. The table behaves like
// `INSERT … ON CONFLICT DO NOTHING` on the primary key; the queue like BullMQ, where adding a job
// whose id is still present returns the existing job and creates nothing. The real Postgres and
// Redis run the same cases in test/integration/github-deliveries.int-spec.ts.
import { HttpException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { GITHUB_EVENT_STEPS } from './github-events.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import {
  GITHUB_WEBHOOK_JOB,
  GithubDeliveryService,
  type GithubWebhookJob,
  githubWebhookJobId,
} from './github-delivery.service.js';

type Status = 'PENDING' | 'DONE' | 'IGNORED' | 'FAILED';

interface Row {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: unknown;
  status: Status;
  attempts?: number;
}

interface FakeJob {
  id: string;
  name: string;
  data: GithubWebhookJob;
  opts: Record<string, unknown>;
  state: 'waiting' | 'active' | 'delayed' | 'failed' | 'completed';
}

class FakeTable {
  readonly rows = new Map<string, Row>();

  createMany({ data }: { data: (Omit<Row, 'status'> & { status?: Status })[] }) {
    let count = 0;
    for (const row of data) {
      if (this.rows.has(row.deliveryId)) continue;
      this.rows.set(row.deliveryId, { status: 'PENDING', ...row });
      count += 1;
    }
    return Promise.resolve({ count });
  }

  findUnique({ where }: { where: { deliveryId: string } }) {
    const row = this.rows.get(where.deliveryId);
    return Promise.resolve(row ? { status: row.status } : null);
  }

  updateMany({
    where,
    data,
  }: {
    where: { deliveryId: string; status: Status };
    data: { status: Status; attempts?: number };
  }) {
    const row = this.rows.get(where.deliveryId);
    if (row?.status !== where.status) return Promise.resolve({ count: 0 });
    Object.assign(row, data);
    return Promise.resolve({ count: 1 });
  }
}

class FakeQueue {
  readonly jobs = new Map<string, FakeJob>();
  adds = 0;
  down = false;

  add(name: string, data: GithubWebhookJob, opts: { jobId: string }) {
    this.adds += 1;
    if (this.down) return Promise.reject(new Error('Connection is closed.'));
    const existing = this.jobs.get(opts.jobId);
    if (existing) return Promise.resolve(existing);
    const job: FakeJob = { id: opts.jobId, name, data, opts, state: 'waiting' };
    this.jobs.set(opts.jobId, job);
    return Promise.resolve(job);
  }

  getJob(id: string) {
    const job = this.jobs.get(id);
    if (!job) return Promise.resolve(undefined);
    return Promise.resolve({
      data: job.data,
      isFailed: () => Promise.resolve(job.state === 'failed'),
      isCompleted: () => Promise.resolve(job.state === 'completed'),
      remove: () => {
        if (this.down) return Promise.reject(new Error('Connection is closed.'));
        this.jobs.delete(id);
        return Promise.resolve();
      },
    });
  }
}

const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
const PAYLOAD = { action: 'opened', number: 7, installation: { id: 31337 } };

const CONNECTED = 7n;

let table: FakeTable;
let queue: FakeQueue;
let service: GithubDeliveryService;

beforeEach(() => {
  table = new FakeTable();
  queue = new FakeQueue();
  service = new GithubDeliveryService(
    new GithubDeliveryRepository({
      githubDelivery: table,
      projectRepo: {
        findUnique: ({ where }: { where: { repoId: bigint } }) =>
          Promise.resolve(where.repoId === CONNECTED ? { id: 'connection' } : null),
      },
    } as unknown as PrismaService),
    queue as unknown as Queue<GithubWebhookJob>,
  );
});

function deliver(deliveryId = DELIVERY_ID, payload: unknown = PAYLOAD) {
  return service.receive({ deliveryId, event: 'pull_request', payload });
}

describe('GithubDeliveryService.receive (UL-318)', () => {
  it('records a new delivery as PENDING and queues one job keyed by its id', async () => {
    await expect(deliver()).resolves.toBe('queued');

    expect([...table.rows.values()]).toEqual([
      {
        deliveryId: DELIVERY_ID,
        event: 'pull_request',
        action: 'opened',
        installationId: 31337n,
        payload: PAYLOAD,
        status: 'PENDING',
      },
    ]);
    const jobId = githubWebhookJobId(DELIVERY_ID);
    expect(jobId).toBe(`gh-${DELIVERY_ID}`);
    expect(queue.jobs.get(jobId)).toMatchObject({
      name: GITHUB_WEBHOOK_JOB,
      data: { deliveryId: DELIVERY_ID, event: 'pull_request', steps: GITHUB_EVENT_STEPS },
      opts: { jobId, attempts: 5 },
    });
  });

  it('answers a redelivery as a duplicate: no second row, no second job', async () => {
    await deliver();
    await expect(deliver()).resolves.toBe('duplicate');

    expect(table.rows.size).toBe(1);
    expect(queue.jobs.size).toBe(1);
  });

  it('keeps two concurrent deliveries of one id to one row and one job', async () => {
    const outcomes = await Promise.all([deliver(), deliver()]);

    expect(outcomes.sort()).toEqual(['duplicate', 'queued']);
    expect(table.rows.size).toBe(1);
    expect(queue.jobs.size).toBe(1);
  });

  it('keeps only the row of a delivery whose repository is not connected (UL-1024)', async () => {
    const payload = { ...PAYLOAD, repository: { id: 8, full_name: 'acme/other' } };
    await expect(deliver(DELIVERY_ID, payload)).resolves.toBe('ignored');

    expect(table.rows.get(DELIVERY_ID)).toMatchObject({
      action: 'opened',
      installationId: 31337n,
      payload: {},
      status: 'IGNORED',
      processedAt: expect.any(Date) as Date,
    });
    expect(queue.adds).toBe(0);
    // Seen: also when the repository is connected by the time it is sent again.
    const again = { ...payload, repository: { id: Number(CONNECTED) } };
    await expect(deliver(DELIVERY_ID, again)).resolves.toBe('duplicate');
    expect(table.rows.get(DELIVERY_ID)?.payload).toEqual({});
    expect(queue.adds).toBe(0);
  });

  it.each([
    ['a connected repository', 'pull_request', { id: Number(CONNECTED) }],
    ['an installation', 'installation', { id: 8 }],
    ['the repositories of an installation', 'installation_repositories', { id: 8 }],
  ])('keeps the body of an event about %s (UL-1024)', async (_label, event, repository) => {
    const payload = { ...PAYLOAD, repository };
    await expect(service.receive({ deliveryId: DELIVERY_ID, event, payload })).resolves.toBe(
      'queued',
    );
    expect(table.rows.get(DELIVERY_ID)).toMatchObject({ payload, status: 'PENDING' });
  });

  it.each(['DONE', 'IGNORED'] as const)(
    'does nothing for a redelivery of a %s delivery',
    async (status) => {
      await deliver();
      table.rows.get(DELIVERY_ID)!.status = status;
      queue.jobs.clear();
      const adds = queue.adds;

      await expect(deliver()).resolves.toBe('duplicate');
      expect(queue.adds).toBe(adds);
      expect(queue.jobs.size).toBe(0);
    },
  );

  it('queues a manual redelivery of a failed delivery again, replacing the failed job', async () => {
    await deliver();
    Object.assign(table.rows.get(DELIVERY_ID)!, { status: 'FAILED', attempts: 15 });
    queue.jobs.get(githubWebhookJobId(DELIVERY_ID))!.state = 'failed';

    await expect(deliver()).resolves.toBe('queued');
    // With a new count: the sweep must not give it up at once (UL-1024).
    expect(table.rows.get(DELIVERY_ID)).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(queue.jobs.get(githubWebhookJobId(DELIVERY_ID))?.state).toBe('waiting');
  });

  it.each([
    ['more, after a rollback', GITHUB_EVENT_STEPS + 1, GITHUB_EVENT_STEPS + 1],
    ['fewer', GITHUB_EVENT_STEPS - 1, GITHUB_EVENT_STEPS],
    ['none', undefined, GITHUB_EVENT_STEPS],
  ])('keeps the greater number of steps when the ended job needed %s', async (_, had, steps) => {
    await deliver();
    table.rows.get(DELIVERY_ID)!.status = 'FAILED';
    const job = queue.jobs.get(githubWebhookJobId(DELIVERY_ID))!;
    job.state = 'failed';
    job.data = { ...job.data, steps: had };

    await deliver();
    expect(queue.jobs.get(githubWebhookJobId(DELIVERY_ID))).toMatchObject({
      state: 'waiting',
      data: { steps },
    });
  });

  it('queues a delivery set to FAILED by hand although its completed job is still there', async () => {
    await deliver();
    table.rows.get(DELIVERY_ID)!.status = 'FAILED';
    queue.jobs.get(githubWebhookJobId(DELIVERY_ID))!.state = 'completed';

    expect(await deliver()).toBe('queued');
    expect(queue.jobs.get(githubWebhookJobId(DELIVERY_ID))?.state).toBe('waiting');
  });

  it.each(['completed', 'failed'] as const)(
    'queues it with the next redelivery when Redis failed before the %s job was removed',
    async (state) => {
      await deliver();
      table.rows.get(DELIVERY_ID)!.status = 'FAILED';
      queue.jobs.get(githubWebhookJobId(DELIVERY_ID))!.state = state;
      queue.down = true;
      await expect(deliver()).rejects.toMatchObject({ status: 503 });
      expect(table.rows.get(DELIVERY_ID)?.status).toBe('PENDING');

      queue.down = false;
      await deliver();
      expect(queue.jobs.get(githubWebhookJobId(DELIVERY_ID))?.state).toBe('waiting');
    },
  );

  it.each(['waiting', 'active', 'delayed'] as const)(
    'leaves a %s job alone on a redelivery',
    async (state) => {
      await deliver();
      const job = queue.jobs.get(githubWebhookJobId(DELIVERY_ID))!;
      job.state = state;
      await expect(deliver()).resolves.toBe('duplicate');
      expect(queue.jobs.get(githubWebhookJobId(DELIVERY_ID))).toBe(job);
      expect(job.state).toBe(state);
    },
  );

  it('answers 503 when the queue is down and queues the delivery on its redelivery', async () => {
    queue.down = true;
    const error = await deliver().then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
    // Stored, not queued: the redelivery GitHub's "failed" mark invites finds a PENDING row.
    expect(table.rows.get(DELIVERY_ID)?.status).toBe('PENDING');
    expect(queue.jobs.size).toBe(0);

    queue.down = false;
    await expect(deliver()).resolves.toBe('duplicate');
    expect(queue.jobs.has(githubWebhookJobId(DELIVERY_ID))).toBe(true);
  });

  it.each([
    ['no action and no installation', { zen: 'Speak like a human.' }, null, null],
    ['a non-string action', { action: 7, installation: { id: 'x' } }, null, null],
    ['an overlong action', { action: 'a'.repeat(65), installation: { id: -1 } }, null, null],
  ])('stores %s as nulls', async (_label, payload, action, installationId) => {
    await deliver(DELIVERY_ID, payload);
    expect(table.rows.get(DELIVERY_ID)).toMatchObject({ action, installationId });
  });
});
