import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import {
  RETENTION_LIMITS,
  RETENTION_SWEEP_EVERY_MS,
  RetentionSweepProcessor,
} from './retention-sweep.processor.js';
import type { RetentionRepository } from './retention.repository.js';

const NOW = new Date('2026-12-30T12:00:00.000Z');
const DAYS_7_BEFORE = new Date('2026-12-23T12:00:00.000Z');
const DAYS_30_BEFORE = new Date('2026-11-30T12:00:00.000Z');
const DAYS_90_BEFORE = new Date('2026-10-01T12:00:00.000Z');
const LIMITS = { batch: 3, batches: 2, pauseMs: 0 };

function setup() {
  const repository = {
    now: vi.fn<RetentionRepository['now']>().mockResolvedValue(NOW),
    deleteOld: vi.fn<RetentionRepository['deleteOld']>().mockResolvedValue(0),
  };
  const metrics = new MetricsService();
  const queue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined) };
  const processor = new RetentionSweepProcessor(
    repository as unknown as RetentionRepository,
    metrics,
    queue as unknown as Queue,
  );
  const calls = (table: string) =>
    repository.deleteOld.mock.calls.filter(([name]) => name === table).length;
  return { processor, repository, metrics, queue, calls };
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RetentionSweepProcessor', () => {
  it('asks for each table with its own period, counted on the clock of the database', async () => {
    const { processor, repository } = setup();
    await expect(processor.process()).resolves.toEqual({
      notifications: 0,
      sessions: 0,
      ai_requests: 0,
      github_deliveries: 0,
      outbox: 0,
    });
    expect(repository.deleteOld.mock.calls).toEqual([
      ['notifications', DAYS_90_BEFORE, RETENTION_LIMITS.batch],
      ['sessions', DAYS_30_BEFORE, RETENTION_LIMITS.batch],
      ['ai_requests', DAYS_30_BEFORE, RETENTION_LIMITS.batch],
      ['github_deliveries', DAYS_30_BEFORE, RETENTION_LIMITS.batch],
      ['outbox', DAYS_7_BEFORE, RETENTION_LIMITS.batch],
    ]);
  });

  it('goes on after a full batch, ends with a short one and counts the rows', async () => {
    const { processor, repository, metrics, calls } = setup();
    repository.deleteOld.mockResolvedValueOnce(3).mockResolvedValueOnce(1);
    await expect(processor.sweep({ ...LIMITS, batches: 5 })).resolves.toMatchObject({
      notifications: 4,
    });
    expect(calls('notifications')).toBe(2);
    expect(await metrics.registry.metrics()).toContain(
      'retention_deleted_total{table="notifications"} 4',
    );
  });

  it('stops at the cap of a run and still gives the other tables theirs', async () => {
    const { processor, repository, calls } = setup();
    repository.deleteOld.mockImplementation((table) =>
      Promise.resolve(table === 'notifications' ? 3 : 0),
    );
    await expect(processor.sweep(LIMITS)).resolves.toMatchObject({ notifications: 6 });
    expect(calls('notifications')).toBe(LIMITS.batches);
    expect(calls('github_deliveries')).toBe(1);
    expect(Logger.prototype.log).toHaveBeenCalledExactlyOnceWith(
      'notifications: 6 old rows deleted, the next run goes on',
    );
  });

  it('cleans the other tables when one fails, and then fails the job', async () => {
    const { processor, repository, calls } = setup();
    repository.deleteOld.mockRejectedValueOnce(new Error('timeout'));
    await expect(processor.sweep(LIMITS)).rejects.toThrow('The retention sweep failed: timeout');
    expect(calls('github_deliveries')).toBe(1);
  });

  it('ends after the batch in flight when the worker stops', async () => {
    const { processor, repository } = setup();
    repository.deleteOld.mockImplementation(() => {
      processor.onModuleDestroy();
      return Promise.resolve(3);
    });
    await processor.sweep(LIMITS);
    expect(repository.deleteOld).toHaveBeenCalledOnce();
    // Nothing about the tables that had no turn, nor about a next run that "goes on".
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });

  it('starts no other batch when the worker stops during the pause', async () => {
    const { processor, repository } = setup();
    repository.deleteOld.mockImplementation(() => {
      // After this batch has returned, so while the sweep waits.
      setTimeout(() => {
        processor.onModuleDestroy();
      }, 0);
      return Promise.resolve(3);
    });
    await processor.sweep({ ...LIMITS, pauseMs: 50 });
    expect(repository.deleteOld).toHaveBeenCalledOnce();
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });

  it('schedules itself every hour, and again when Redis refuses', async () => {
    vi.useFakeTimers();
    const { processor, queue } = setup();
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error('LOADING'));
    processor.onApplicationBootstrap();
    expect(queue.upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'retention-sweep',
      { every: RETENTION_SWEEP_EVERY_MS },
      { name: 'sweep' },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2);
    processor.onModuleDestroy();
  });
});
