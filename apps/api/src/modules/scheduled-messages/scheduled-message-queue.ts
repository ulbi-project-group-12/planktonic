import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';

/** The delayed job that sends one version of a scheduled message. */
export const SEND_SCHEDULED_JOB = 'send';
/** The repeatable job that queues due messages whose job was lost. */
export const SWEEP_SCHEDULED_JOB = 'sweep';
/** Id of the job scheduler behind the sweep: one per queue, whichever worker upserts it. */
export const SWEEP_SCHEDULER_ID = 'scheduled-messages-sweep';
export const SWEEP_EVERY_MS = 60_000;

export interface SendScheduledJob {
  scheduledMessageId: string;
  version: number;
}

export type ScheduledJobResult =
  | { outcome: 'sent'; messageId: string }
  | { outcome: 'failed'; code: string }
  | { outcome: 'skipped' }
  | { outcome: 'swept'; queued: number; released: number };

/**
 * The job id of one version of a scheduled message: the first guard against a duplicate (BullMQ
 * ignores an `add` whose id it still holds). Not the only one: a job id is gone after `remove`,
 * the retention trim or a lost Redis, so the claim on `version` in Postgres, checked again by the
 * insert (UL-590), and the message's `clientMsgId` are what make a second run harmless (ADR-0003).
 * No ':' in a BullMQ custom id.
 */
export function sendJobId(scheduledMessageId: string, version: number): string {
  return `send-${scheduledMessageId}-v${String(version)}`;
}

/** Attempts of one send: transient errors (the database blinked) retry, a refusal does not. */
export const SEND_ATTEMPTS = 5;

/**
 * Producer side of the scheduled-messages queue, used by the api (create, edit, move, delete) and
 * by the worker's sweep. Completed jobs stay for the queue's retention (a day), not removed at once,
 * so a second `add` of the same version in that time is a no-op.
 */
@Injectable()
export class ScheduledMessageQueue {
  private readonly logger = new Logger(ScheduledMessageQueue.name);

  constructor(
    @InjectQueue(QUEUES.scheduledMessages)
    private readonly queue: Queue<SendScheduledJob, ScheduledJobResult>,
  ) {}

  /** Queues the send of this version at `sendAt` (at once when it is already due). */
  async enqueue(
    row: { id: string; version: number; sendAt: Date },
    now = Date.now(),
  ): Promise<void> {
    await this.queue.add(
      SEND_SCHEDULED_JOB,
      { scheduledMessageId: row.id, version: row.version },
      {
        jobId: sendJobId(row.id, row.version),
        delay: Math.max(0, row.sendAt.getTime() - now),
        attempts: SEND_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5_000 },
      },
    );
  }

  /**
   * The sweep's enqueue: makes sure this version of a due pending message has a live job. A plain
   * `add` is not enough, as BullMQ ignores it while it still holds a job of that id, and a job
   * that used up its attempts (the claim kept failing through a database outage) stays in the
   * failed set for the retention. Such a finished job is removed and queued again with fresh
   * attempts; a waiting, delayed or running one is left alone. True when it queued a job.
   */
  async requeue(
    row: { id: string; version: number; sendAt: Date },
    now = Date.now(),
  ): Promise<boolean> {
    const job = await this.queue.getJob(sendJobId(row.id, row.version));
    if (job !== undefined) {
      const state = await job.getState();
      if (state !== 'failed' && state !== 'completed') return false;
      await job.remove();
    }
    await this.enqueue(row, now);
    return true;
  }

  /**
   * Queues it, but a Redis outage does not fail the request: the row is stored and the sweep
   * queues it once it is due. Logged, so the outage is seen.
   */
  async enqueueOrLeaveToSweep(row: { id: string; version: number; sendAt: Date }): Promise<void> {
    try {
      await this.enqueue(row);
    } catch (error) {
      this.logger.warn(
        `Scheduled message ${row.id} not queued, the sweep will: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Drops the job of an old version. Best effort: a job that is running or already gone stays as
   * it is, and a stale job that does fire finds a newer version and does nothing.
   */
  async discard(scheduledMessageId: string, version: number): Promise<void> {
    try {
      await this.queue.remove(sendJobId(scheduledMessageId, version));
    } catch (error) {
      this.logger.warn(
        `Stale job of scheduled message ${scheduledMessageId} not removed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Registers the sweep. Idempotent: every worker upserts the same scheduler id. */
  async scheduleSweep(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_SCHEDULER_ID,
      { every: SWEEP_EVERY_MS },
      { name: SWEEP_SCHEDULED_JOB },
    );
  }
}
