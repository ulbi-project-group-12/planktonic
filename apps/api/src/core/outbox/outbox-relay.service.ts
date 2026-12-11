import { getQueueToken } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Queue } from 'bullmq';
import type { QueueName } from '../queue/queue-names.js';
import { OUTBOX_EVENTS, isOutboxEventType } from './outbox-events.js';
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

  private async enqueue(rows: OutboxRow[]): Promise<void> {
    for (const row of rows) {
      // relayBatch selects only known types; the guard keeps the lookup typed.
      if (!isOutboxEventType(row.type)) continue;
      const route = OUTBOX_EVENTS[row.type];
      await this.queue(route.queue).add(route.job, row.payload, {
        ...route.options,
        jobId: row.id,
      });
    }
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
