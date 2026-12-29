import { getQueueToken } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { JobsOptions, Queue } from 'bullmq';
import type { QueueName } from '../queue/queue-names.js';
import { OUTBOX_EVENTS, type OutboxRoute, isOutboxEventType } from './outbox-events.js';
import { OutboxRepository, type OutboxRow } from './outbox.repository.js';

/** Rows moved per transaction; a run repeats batches until fewer than this are left. */
export const OUTBOX_RELAY_BATCH = 100;

/** Batches per run at most, so one run never holds the worker for long. */
export const OUTBOX_RELAY_MAX_BATCHES = 50;

/**
 * Moves unrelayed outbox rows to their queues (UL-256). Runs in the worker, from the
 * `outbox.relay` job every 2 s (outbox-relay.processor.ts).
 *
 * Each row becomes a job with `jobId = outbox.id`: if the relay adds a row and fails before the
 * row is marked processed, the next run adds it again and BullMQ, seeing the same id, keeps the
 * one job. `processed_at` keeps the next runs from reading the row at all. Together they make one
 * job per row; either alone does not (without the id a retried batch duplicates jobs, without the
 * mark every run rereads every row ever written).
 *
 * A route with `deduplication` (UL-388) is the exception: BullMQ drops a row whose id has a job
 * waiting, and the row is still marked processed. That job does the work of both.
 */
@Injectable()
export class OutboxRelayService {
  private readonly logger = new Logger(OutboxRelayService.name);
  private readonly queues = new Map<QueueName, Queue>();

  constructor(
    private readonly repository: OutboxRepository,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Relays until no row is left (or the batch cap); returns how many rows moved. */
  async relay(): Promise<number> {
    const types = Object.keys(OUTBOX_EVENTS);
    let total = 0;
    for (let batch = 0; batch < OUTBOX_RELAY_MAX_BATCHES; batch += 1) {
      const moved = await this.repository.relayBatch(types, OUTBOX_RELAY_BATCH, (rows) =>
        this.enqueue(rows),
      );
      total += moved;
      if (moved < OUTBOX_RELAY_BATCH) break;
    }
    if (total > 0) this.logger.debug(`Relayed ${String(total)} outbox rows`);
    return total;
  }

  /**
   * One `addBulk` per queue, not one `add` per row: a batch costs a Redis round trip per queue,
   * so a slow Redis cannot stretch a full batch past the transaction timeout, roll it back and
   * make every next run retry the same rows while the later ones never move.
   */
  private async enqueue(rows: OutboxRow[]): Promise<void> {
    const jobs = new Map<QueueName, { name: string; data: unknown; opts: JobsOptions }[]>();
    for (const row of rows) {
      // relayBatch selects only known types; the guard keeps the lookup typed.
      if (!isOutboxEventType(row.type)) continue;
      const route: OutboxRoute = OUTBOX_EVENTS[row.type];
      const queued = jobs.get(route.queue) ?? [];
      queued.push({
        name: route.job,
        data: row.payload,
        opts: { ...route.options, ...deduplicationOf(route, row), jobId: row.id },
      });
      jobs.set(route.queue, queued);
    }
    for (const [name, queued] of jobs) await this.queue(name).addBulk(queued);
  }

  private queue(name: QueueName): Queue {
    let queue = this.queues.get(name);
    if (queue === undefined) {
      queue = this.moduleRef.get<Queue>(getQueueToken(name), { strict: false });
      this.queues.set(name, queue);
    }
    return queue;
  }
}

/** A payload its schema refuses gets a job of its own: its processor is the one to refuse it. */
function deduplicationOf(
  route: OutboxRoute,
  { payload }: OutboxRow,
): Pick<JobsOptions, 'deduplication'> {
  if (route.deduplication === undefined) return {};
  const parsed = route.payload.safeParse(payload);
  return parsed.success ? { deduplication: route.deduplication(parsed.data) } : {};
}
