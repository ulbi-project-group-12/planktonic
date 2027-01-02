import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';

export const PUSH_MESSAGE_JOB = 'message';
/** The second look at a message, for one recipient who was online at the first (UL-724). */
export const PUSH_LATE_JOB = 'late';

export interface PushMessageJob {
  messageId: string;
  /** Only in a late job: the one recipient it is for. */
  userId?: string;
}

/**
 * How long after a send the worker looks at the message (UL-497). A recipient who has the channel
 * open reads it within this time, and then gets no push.
 */
export const PUSH_DELAY_MS = 5_000;

/** How much longer somebody who is online has to read the message in the app (UL-724). */
export const PUSH_ONLINE_DELAY_MS = 90_000;

/**
 * Puts jobs on the push queue: one per new message from the api, keyed by the message id, and one
 * per online recipient from the worker, keyed by both ids. A repeated enqueue is a no-op.
 *
 * Nothing here throws: the message is already saved and delivered over the socket, so a Redis
 * outage costs the push, not the send. One attempt per job (BullMQ's default): a retry would push
 * again to the devices that already got it.
 */
@Injectable()
export class PushProducer {
  private readonly logger = new Logger(PushProducer.name);

  constructor(
    @InjectQueue(QUEUES.pushMessage) private readonly queue: Queue<PushMessageJob, unknown>,
  ) {}

  messageCreated(messageId: string): Promise<void> {
    return this.add(
      PUSH_MESSAGE_JOB,
      { messageId },
      { jobId: `message-${messageId}`, delay: PUSH_DELAY_MS },
    );
  }

  /** `-`, not `:`, in the id: BullMQ refuses a custom id with a colon. */
  recipientOnline(messageId: string, userId: string): Promise<void> {
    return this.add(
      PUSH_LATE_JOB,
      { messageId, userId },
      { jobId: `push-late-${userId}-${messageId}`, delay: PUSH_ONLINE_DELAY_MS, attempts: 1 },
    );
  }

  private async add(name: string, data: PushMessageJob, options: JobsOptions): Promise<void> {
    try {
      await this.queue.add(name, data, options);
    } catch (error) {
      this.logger.warn(
        `Push for message ${data.messageId} not queued: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }
}
