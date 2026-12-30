import { setTimeout as sleep } from 'node:timers/promises';
import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { registerWithRetry } from '../../core/queue/register-with-retry.js';
import { RETENTION_DAYS, RETENTION_TABLES, type RetentionTable } from './retention.policy.js';
import { RetentionRepository } from './retention.repository.js';

/** The repeatable job; the only one of this queue. */
export const RETENTION_SWEEP_JOB = 'sweep';
export const RETENTION_SWEEP_SCHEDULER_ID = 'retention-sweep';
export const RETENTION_SWEEP_EVERY_MS = 60 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

export interface RetentionLimits {
  /** Most rows one statement picks. */
  batch: number;
  /** Most statements for one table in one run. */
  batches: number;
  /** The pause between two of them, for everybody else who uses the database. */
  pauseMs: number;
}

export const RETENTION_LIMITS: RetentionLimits = { batch: 1_000, batches: 50, pauseMs: 100 };

export type RetentionSweepResult = Partial<Record<RetentionTable, number>>;

/**
 * Deletes old rows of the service tables every hour (UL-910): what and after how long is in
 * `retention.policy.ts`, which rows must stay in `retention.repository.ts`. A table that is large when
 * the sweep first meets it is emptied over many runs: each takes at most `RETENTION_LIMITS`.
 *
 * One attempt: the next hour's run is the retry, and the batches already deleted stay so. Two workers
 * at once share the rows. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.retentionSweep)
export class RetentionSweepProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private stopRegistering: (() => void) | undefined;
  private stopping = false;

  constructor(
    private readonly repository: RetentionRepository,
    private readonly metrics: MetricsService,
    @InjectQueue(QUEUES.retentionSweep) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Every worker upserts the same id, so there is one scheduler. Not awaited: while Redis is
    // unreachable the worker's connection waits for it, and startup must not wait with it.
    this.stopRegistering = registerWithRetry(
      () =>
        this.queue.upsertJobScheduler(
          RETENTION_SWEEP_SCHEDULER_ID,
          { every: RETENTION_SWEEP_EVERY_MS },
          { name: RETENTION_SWEEP_JOB },
        ),
      (error) => {
        this.logger.error(
          `Could not schedule the retention sweep, will retry: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  onModuleDestroy(): void {
    this.stopRegistering?.();
    // The worker waits for its active job when it closes: end after the batch in flight.
    this.stopping = true;
  }

  process(): Promise<RetentionSweepResult> {
    return this.sweep(RETENTION_LIMITS);
  }

  async sweep(limits: RetentionLimits): Promise<RetentionSweepResult> {
    const now = await this.repository.now();
    const result: RetentionSweepResult = {};
    const failures: unknown[] = [];
    for (const table of RETENTION_TABLES) {
      const before = new Date(now.getTime() - RETENTION_DAYS[table] * DAY_MS);
      try {
        result[table] = await this.sweepTable(table, before, limits);
      } catch (error) {
        // One table that cannot be cleaned must not keep the others from it.
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      const reasons = failures.map((error) =>
        error instanceof Error ? error.message : String(error),
      );
      throw new AggregateError(failures, `The retention sweep failed: ${reasons.join('; ')}`);
    }
    return result;
  }

  /**
   * Batch after batch until one comes back short or the run has had its share. A commit whose check
   * results are held by a request can make a batch short too: the rest then waits for the next run.
   */
  private async sweepTable(
    table: RetentionTable,
    before: Date,
    { batch, batches, pauseMs }: RetentionLimits,
  ): Promise<number> {
    let total = 0;
    for (let done = 0; done < batches; done += 1) {
      if (done > 0) await sleep(pauseMs);
      // The worker may have begun to stop during the pause.
      if (this.stopping) break;
      const deleted = await this.repository.deleteOld(table, before, batch);
      total += deleted;
      this.metrics.retentionDeleted.inc({ table }, deleted);
      if (deleted < batch) return total;
    }
    if (this.stopping) return total;
    this.logger.log(`${table}: ${String(total)} old rows deleted, the next run goes on`);
    return total;
  }
}
