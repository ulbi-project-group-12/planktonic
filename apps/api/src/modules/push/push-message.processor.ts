import { Processor } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { PUSH_BODY_MAX_LENGTH, type PushPayload, truncate } from './push-provider.js';
import { PUSH_SUPPRESSION, type PushSuppression } from './push-suppression.js';
import type { PushMessageJob } from './push.producer.js';
import { type PushMessage, PushRepository } from './push.repository.js';
import { type PushReport, PushSender } from './push.sender.js';

/** What the phone shows for a message: who wrote, where, and the start of the text. */
export function messagePayload(message: PushMessage): PushPayload {
  const direct = message.channel.type === 'DM' || message.channel.type === 'GROUP';
  return {
    title:
      direct || message.channel.name === null
        ? message.authorName
        : `${message.authorName} · #${message.channel.name}`,
    body: truncate(message.bodyText, PUSH_BODY_MAX_LENGTH),
    threadId: message.channelId,
    data: {
      type: 'message',
      workspaceId: message.channel.workspaceId,
      channelId: message.channelId,
      messageId: message.id,
    },
  };
}

/**
 * Worker side of the push queue (UL-497): a new message in a direct conversation (DM or group)
 * goes to every other member's devices. Mentions in channels join once mentions exist (UL-234).
 * Recipients who already read the message or have the channel open are dropped through
 * PUSH_SUPPRESSION.
 *
 * One attempt per job: a retry would push again to the devices that already got it.
 */
/** A push older than this is news nobody wants: after a worker outage the backlog is dropped. */
export const PUSH_MAX_AGE_MS = 10 * 60 * 1000;

@Processor(QUEUES.pushMessage, { concurrency: 10 })
export class PushMessageProcessor extends QueueProcessor {
  constructor(
    private readonly repository: PushRepository,
    private readonly sender: PushSender,
    @Inject(PUSH_SUPPRESSION) private readonly suppression: PushSuppression,
  ) {
    super();
  }

  async process(job: Job<PushMessageJob>): Promise<PushReport | null> {
    if (!this.sender.enabled) return null;
    const message = await this.repository.findMessage(job.data.messageId);
    if (!message || message.channel.archived) return null;
    if (Date.now() - message.createdAt.getTime() > PUSH_MAX_AGE_MS) return null;
    const recipients = await this.recipients(message);
    if (recipients.length === 0) return null;
    const suppressed = await this.suppression.suppressed(
      message.channelId,
      message.seq,
      recipients,
    );
    return this.sender.sendToUsers(
      recipients.filter((userId) => !suppressed.has(userId)),
      messagePayload(message),
    );
  }

  private recipients(message: PushMessage): Promise<string[]> {
    if (message.channel.type === 'DM' || message.channel.type === 'GROUP') {
      return this.repository.findChannelRecipients(
        message.channelId,
        message.channel.workspaceId,
        message.authorId,
      );
    }
    return Promise.resolve([]);
  }
}
