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
 * Worker side of scheduled messages (UL-201). A `send` job claims the version it was queued for
 * and sends it (ScheduledMessageSender); a stale job (the message was edited, moved, sent now or
 * deleted since) finds nothing to claim and does nothing. A refusal fails the message for good;
 * a transient error is thrown, so BullMQ retries it, and after the last attempt the message fails
 * with `server.internal` rather than staying "sending" forever.
 *
 * The `sweep` job runs every minute and queues every pending message that is already due. It is
 * what sends a message whose job never reached Redis (the api could not enqueue it) or was lost
 * with Redis data: the job is a convenience for timing, Postgres is the record.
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
    if (row === null) return { outcome: 'skipped' };

    try {
      const result = await this.sender.send(row, { enforceLateness: true });
      return result.outcome === 'sent'
        ? { outcome: 'sent', messageId: result.message.id }
        : { outcome: 'failed', code: result.code };
    } catch (error) {
      const attempts = job.opts.attempts ?? 1;
      if (job.attemptsMade + 1 >= attempts) await this.sender.giveUp(row);
      throw error;
    }
  }

  private async sweep(): Promise<ScheduledJobResult> {
    const due = await this.repository.findDue(new Date(), SWEEP_BATCH);
    for (const row of due) await this.queue.enqueue(row);
    return { outcome: 'swept', queued: due.length };
  }
}
