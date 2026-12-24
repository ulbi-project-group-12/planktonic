import { Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  type ScheduledJobResult,
  ScheduledMessageQueue,
  type SendScheduledJob,
  SWEEP_SCHEDULED_JOB,
} from './scheduled-message-queue.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import { ScheduledMessagesRepository } from './scheduled-messages.repository.js';

/** Most due messages one sweep queues; the next sweep takes the rest. */
const SWEEP_BATCH = 500;
/**
 * How long a message may stay SENDING before the sweep takes it back. A live send refreshes it on
 * every attempt and all attempts take under two minutes, so only an abandoned one gets this old.
 */
export const STALE_SENDING_MS = 10 * 60_000;

/**
 * Worker side of scheduled messages (UL-201). A `send` job claims the version it was queued for
 * and sends it (ScheduledMessageSender); a stale job (the message was edited, moved, sent now or
 * deleted since) finds nothing to claim and does nothing, and one that loses its claim while it
 * sends publishes nothing (UL-590). A refusal fails the message for good;
 * a transient error is thrown, so BullMQ retries it, and after the last attempt the message fails
 * with `server.internal` rather than staying "sending" forever.
 *
 * The `sweep` job runs every minute and queues every pending message that is already due. It is
 * what sends a message whose job never reached Redis (the api could not enqueue it), was lost
 * with Redis data, or used up its attempts before it could even claim the row (the database was
 * down): the job is a convenience for timing, Postgres is the record. It also takes back a message
 * left SENDING by a process that died mid-send (or could not record the outcome), which would
 * otherwise refuse every edit, send-now and delete for good.
 */
@Processor(QUEUES.scheduledMessages)
export class ScheduledMessagesProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly repository: ScheduledMessagesRepository,
    private readonly sender: ScheduledMessageSender,
    private readonly queue: ScheduledMessageQueue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Not awaited: while Redis is unreachable the worker's connection waits for it, and startup
    // must not wait with it.
    this.queue.scheduleSweep().catch((error: unknown) => {
      this.logger.error(
        `Could not schedule the sweep: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async process(job: Job<SendScheduledJob, ScheduledJobResult>): Promise<ScheduledJobResult> {
    if (job.name === SWEEP_SCHEDULED_JOB) return this.sweep();

    const { scheduledMessageId, version } = job.data;
    const row = await this.repository.claimForJob(scheduledMessageId, version);
    if (row === null) return this.unclaimed(scheduledMessageId, version);

    try {
      const result = await this.sender.send(row, { enforceLateness: true });
      if (result.outcome === 'stale') return { outcome: 'skipped' };
      return result.outcome === 'sent'
        ? { outcome: 'sent', messageId: result.message.id }
        : { outcome: 'failed', code: result.code };
    } catch (error) {
      const attempts = job.opts.attempts ?? 1;
      if (job.attemptsMade + 1 >= attempts) await this.sender.giveUp(row);
      throw error;
    }
  }

  /**
   * A job with nothing to claim. Normally stale; but if its own version is SENT, an earlier run
   * committed the send and may have died before telling the author, so tell them now (UL-590).
   */
  private async unclaimed(id: string, version: number): Promise<ScheduledJobResult> {
    const row = await this.repository.findById(id);
    if (row?.status !== 'SENT' || row.version !== version || row.messageId === null) {
      return { outcome: 'skipped' };
    }
    this.sender.notify(row);
    return { outcome: 'sent', messageId: row.messageId };
  }

  private async sweep(): Promise<ScheduledJobResult> {
    const now = new Date();
    let queued = 0;
    for (const row of await this.repository.findDue(now, SWEEP_BATCH)) {
      if (await this.queue.requeue(row, now.getTime())) queued += 1;
    }

    let released = 0;
    const before = new Date(now.getTime() - STALE_SENDING_MS);
    for (const stale of await this.repository.findStaleSending(before, SWEEP_BATCH)) {
      const row = await this.repository.releaseStale(stale.id, stale.version, before);
      if (row === null) continue;
      // It was meant to go out already (its time came, or the author said "send now"): at once.
      await this.queue.enqueue({ ...row, sendAt: now }, now.getTime());
      this.sender.notify(row);
      released += 1;
    }
    return { outcome: 'swept', queued, released };
  }
}
