// UL-319: the three outcomes of a GitHub delivery job, over an in-memory delivery table and a
// stub router. BullMQ's own retry loop is not run here: a job is the object the Worker passes to
// `process`, with `attemptsMade` set as BullMQ sets it before each attempt.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubDeliveryRepository, StoredDelivery } from './github-delivery.repository.js';
import type { GithubWebhookJob } from './github-delivery.service.js';
import type { GithubEventRouter } from './github-event-router.js';
import {
  GITHUB_EVENT_STEPS,
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
} from './github-events.js';
import { GithubWebhookProcessor } from './github-webhook.processor.js';
import type { InstallationEventsRepository } from './installation-events.repository.js';

const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';

interface Row extends StoredDelivery {
  attempts: number;
  lastError: string | null;
  processedAt: Date | null;
}

class FakeDeliveries {
  readonly rows = new Map<string, Row>();

  add(event: string, action: string | null, status: Row['status'] = 'PENDING'): void {
    this.rows.set(DELIVERY_ID, {
      deliveryId: DELIVERY_ID,
      event,
      action,
      installationId: 31337n,
      payload: { action },
      status,
      attempts: 0,
      lastError: null,
      processedAt: null,
    });
  }

  row(): Row {
    const row = this.rows.get(DELIVERY_ID);
    if (!row) throw new Error('no row');
    return row;
  }

  find(deliveryId: string): Promise<StoredDelivery | null> {
    return Promise.resolve(this.rows.get(deliveryId) ?? null);
  }

  installationPending = false;

  isInstallationPending(): Promise<boolean> {
    return Promise.resolve(this.installationPending);
  }

  countAttempt(deliveryId: string): Promise<void> {
    const row = this.rows.get(deliveryId);
    if (row) row.attempts += 1;
    return Promise.resolve();
  }

  settle(deliveryId: string, status: 'DONE' | 'IGNORED'): Promise<void> {
    const row = this.rows.get(deliveryId);
    if (row?.status === 'PENDING') Object.assign(row, { status, processedAt: new Date() });
    return Promise.resolve();
  }

  fail(deliveryId: string, error: string): Promise<void> {
    const row = this.rows.get(deliveryId);
    if (row?.status === 'PENDING') {
      Object.assign(row, { status: 'FAILED', processedAt: new Date(), lastError: error });
    }
    return Promise.resolve();
  }
}

class RecordingHandler implements GithubEventHandler {
  readonly seen: GithubDelivery[] = [];
  failWith: Error | null = null;

  handle(delivery: GithubDelivery): Promise<void> {
    this.seen.push(delivery);
    return this.failWith ? Promise.reject(this.failWith) : Promise.resolve();
  }
}

let deliveries: FakeDeliveries;
let handler: RecordingHandler;
let processor: GithubWebhookProcessor;
const applyResumed = vi.fn<InstallationEventsRepository['applyResumed']>();

beforeEach(() => {
  applyResumed.mockReset().mockResolvedValue();
  deliveries = new FakeDeliveries();
  handler = new RecordingHandler();
  const router = {
    handlersFor: (event: string, action: string | null) =>
      event === 'pull_request' && action === 'opened' ? [handler] : [],
  };
  processor = new GithubWebhookProcessor(
    deliveries as unknown as GithubDeliveryRepository,
    router as unknown as GithubEventRouter,
    { applyResumed } as unknown as InstallationEventsRepository,
  );
});

/** The job of attempt `attempt` (1-based) out of `attempts`, as the Worker hands it over. */
function job(attempt = 1, attempts = 5): Job<GithubWebhookJob> {
  return {
    id: `gh-${DELIVERY_ID}`,
    data: { deliveryId: DELIVERY_ID, event: 'pull_request' },
    attemptsMade: attempt - 1,
    opts: { attempts },
    updateData(this: { data: GithubWebhookJob }, data: GithubWebhookJob) {
      this.data = data;
      return Promise.resolve();
    },
  } as unknown as Job<GithubWebhookJob>;
}

describe('GithubWebhookProcessor (UL-319)', () => {
  it('marks a delivery of a listed event DONE after its handlers ran', async () => {
    deliveries.add('pull_request', 'opened');

    await expect(processor.process(job())).resolves.toBe('DONE');
    expect(handler.seen.map(({ deliveryId }) => deliveryId)).toEqual([DELIVERY_ID]);
    expect(deliveries.row()).toMatchObject({ status: 'DONE', attempts: 1, lastError: null });
    expect(deliveries.row().processedAt).toBeInstanceOf(Date);
  });

  it('leaves a delivery of a newer version to a worker of that version (UL-322)', async () => {
    deliveries.add('pull_request', 'opened');
    const moveToDelayed = vi.fn(() => Promise.resolve());
    const newer = Object.assign(job(), { moveToDelayed });
    newer.data = { ...newer.data, steps: GITHUB_EVENT_STEPS + 1 };

    const before = Date.now();
    await expect(processor.process(newer, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 'token');
    const [wakeAt] = moveToDelayed.mock.calls[0] as unknown as [number];
    expect(wakeAt).toBeGreaterThan(before);
    expect(handler.seen).toEqual([]);
    expect(deliveries.row()).toMatchObject({ status: 'PENDING', attempts: 0 });

    // One line when it is first put back, then one in twenty: a stuck job stays visible.
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (let started = 1; started <= 21; started += 1) {
      newer.attemptsStarted = started;
      await expect(processor.process(newer, 'token')).rejects.toBeInstanceOf(DelayedError);
    }
    const line =
      `GitHub delivery ${DELIVERY_ID} needs steps ${String(GITHUB_EVENT_STEPS + 1)}, this worker ` +
      `has ${String(GITHUB_EVENT_STEPS)}: left to a newer worker`;
    expect(warn.mock.calls).toEqual([[line], [line]]);
    warn.mockRestore();

    newer.data = { ...newer.data, steps: GITHUB_EVENT_STEPS };
    await expect(processor.process(newer, 'token')).resolves.toBe('DONE');
  });

  it('keeps a job of an older version for workers of this one once it has begun', async () => {
    deliveries.add('pull_request', 'opened');
    handler.failWith = new Error('unreachable');
    const older = job();
    older.data = { ...older.data, steps: GITHUB_EVENT_STEPS - 1 };
    await expect(processor.process(older)).rejects.toThrow('unreachable');
    expect(older.data).toEqual({
      deliveryId: DELIVERY_ID,
      event: 'pull_request',
      steps: GITHUB_EVENT_STEPS,
    });
  });

  it('marks a listed event without a handler yet DONE', async () => {
    deliveries.add('check_suite', 'completed');

    await expect(processor.process(job())).resolves.toBe('DONE');
    expect(deliveries.row().status).toBe('DONE');
  });

  it.each([
    ['an event §8 does not list', 'issues', 'opened'],
    ['an action §8 does not list', 'pull_request', 'labeled'],
    ['an event without an action', 'ping', null],
  ])('marks %s IGNORED without running a handler', async (_label, event, action) => {
    deliveries.add(event, action);

    await expect(processor.process(job())).resolves.toBe('IGNORED');
    expect(handler.seen).toEqual([]);
    expect(deliveries.row()).toMatchObject({ status: 'IGNORED', attempts: 1 });
  });

  it('leaves a failed attempt PENDING for BullMQ to retry, then marks the last one FAILED', async () => {
    deliveries.add('pull_request', 'opened');
    handler.failWith = new Error('GitHub API answered 502');

    for (const attempt of [1, 2, 3, 4]) {
      await expect(processor.process(job(attempt))).rejects.toThrow('GitHub API answered 502');
      expect(deliveries.row()).toMatchObject({ status: 'PENDING', attempts: attempt });
    }
    await expect(processor.process(job(5))).rejects.toThrow('GitHub API answered 502');
    expect(deliveries.row()).toMatchObject({
      status: 'FAILED',
      attempts: 5,
      lastError: 'Error: GitHub API answered 502',
    });
  });

  it('marks a delivery FAILED at once when a handler throws UnrecoverableError', async () => {
    deliveries.add('pull_request', 'opened');
    handler.failWith = new UnrecoverableError('payload has no pull_request');

    await expect(processor.process(job(1))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(deliveries.row()).toMatchObject({
      status: 'FAILED',
      attempts: 1,
      lastError: 'UnrecoverableError: payload has no pull_request',
    });
  });

  it('marks a delivery IGNORED when its handler says it is not ours (UL-322)', async () => {
    deliveries.add('pull_request', 'opened');
    handler.failWith = new GithubDeliveryIgnored('repository 7 is not connected');

    await expect(processor.process(job(1))).resolves.toBe('IGNORED');
    expect(deliveries.row()).toMatchObject({ status: 'IGNORED', attempts: 1, lastError: null });
  });

  it.each(['DONE', 'IGNORED', 'FAILED'] as const)(
    'skips a delivery already %s without counting an attempt',
    async (status) => {
      deliveries.add('pull_request', 'opened', status);

      await expect(processor.process(job())).resolves.toBe('SKIPPED');
      expect(handler.seen).toEqual([]);
      expect(deliveries.row()).toMatchObject({ status, attempts: 0 });
    },
  );

  it('resumes the installation of an event before its handlers run (UL-1024)', async () => {
    deliveries.add('pull_request', 'opened');
    applyResumed.mockImplementation(() => {
      expect(handler.seen).toEqual([]);
      return Promise.resolve();
    });

    await expect(processor.process(job())).resolves.toBe('DONE');
    expect(applyResumed).toHaveBeenCalledExactlyOnceWith(31337n, DELIVERY_ID);
    expect(handler.seen).toHaveLength(1);
  });

  it('puts an event back, without an attempt, until its installation is known (UL-1024)', async () => {
    deliveries.add('pull_request', 'opened');
    deliveries.installationPending = true;
    const moveToDelayed = vi.fn(() => Promise.resolve());
    const waiting = Object.assign(job(), { moveToDelayed });

    await expect(processor.process(waiting, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 'token');
    expect(handler.seen).toEqual([]);
    expect(deliveries.row()).toMatchObject({ status: 'PENDING', attempts: 0 });

    expect(applyResumed).not.toHaveBeenCalled();

    deliveries.installationPending = false;
    await expect(processor.process(waiting, 'token')).resolves.toBe('DONE');
  });

  it.each([
    ['installation', 'unsuspend', 'DONE'],
    ['installation_repositories', 'removed', 'DONE'],
    ['pull_request', 'labeled', 'IGNORED'],
  ])('never holds back %s %s (UL-1024)', async (event, action, outcome) => {
    deliveries.add(event, action);
    deliveries.installationPending = true;
    await expect(processor.process(job())).resolves.toBe(outcome);
    expect(applyResumed).not.toHaveBeenCalled();
  });

  it('skips a job whose delivery row is gone', async () => {
    await expect(processor.process(job())).resolves.toBe('SKIPPED');
  });
});
