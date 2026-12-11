import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';

export const PUSH_MESSAGE_JOB = 'message';

export interface PushMessageJob {
  messageId: string;
}

/**
 * How long after a send the worker looks at the message (UL-497). A recipient who has the channel
 * open reads it within this time, and then gets no push (once read state and presence take part,
 * PUSH_SUPPRESSION).
 */
export const PUSH_DELAY_MS = 5_000;

/**
 * Api side of the push queue: one job per new message, keyed by the message id, so a repeated
 * enqueue of the same message is a no-op.
 */
@Injectable()
export class PushProducer {
  private readonly logger = new Logger(PushProducer.name);

  constructor(
    @InjectQueue(QUEUES.pushMessage) private readonly queue: Queue<PushMessageJob, unknown>,
  ) {}

  /**
   * Never throws: the message is already saved and delivered over the socket, so a Redis outage
   * costs the push, not the send.
   */
  async messageCreated(messageId: string): Promise<void> {
    try {
      await this.queue.add(
        PUSH_MESSAGE_JOB,
        { messageId },
        { jobId: `message-${messageId}`, delay: PUSH_DELAY_MS },
      );
    } catch (error) {
      this.logger.warn(
        `Push for message ${messageId} not queued: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }
}
