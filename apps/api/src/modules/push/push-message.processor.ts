import { Processor } from '@nestjs/bullmq';
import { DEFAULT_NOTIFICATION_LEVEL } from '@app/contracts';
import type { Job } from 'bullmq';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { PresenceConnection } from '../../core/realtime/presence/presence.connection.js';
import { NotificationLevelRepository } from '../notifications/notification-level.repository.js';
import { PushMarks } from './push-marks.js';
import { PUSH_BODY_MAX_LENGTH, type PushPayload, truncate } from './push-provider.js';
import {
  PUSH_ONLINE_DELAY_MS,
  type PushLateJob,
  type PushMessageJob,
  PushProducer,
} from './push.producer.js';
import { type PushMessage, PushRepository } from './push.repository.js';
import { type PushReport, PushSender } from './push.sender.js';
import { type PushSkipReason, shouldPush } from './should-push.js';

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

/** A push older than this is news nobody wants: after a worker outage the backlog is dropped. */
export const PUSH_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * Worker side of the push queue (UL-497): a new message in a direct conversation (DM or group)
 * goes to the devices of every other member whom `shouldPush` lets through (UL-724). Somebody who
 * is online gets a job of their own instead, `PUSH_ONLINE_DELAY_MS` later (`PushLateProcessor`). It
 * asks everything again, so a message read meanwhile is not pushed: that is why nothing has to remove
 * the job on a read.
 * Messages in channels push nobody: a mention there is a notification of its own.
 *
 * A job runs once. It has one attempt, and with `maxStalledCount: 0` BullMQ fails a job whose worker
 * was lost instead of running it again: either would push again to the devices that already got it.
 */
@Processor(QUEUES.pushMessage, { concurrency: 10, maxStalledCount: 0 })
export class PushMessageProcessor extends QueueProcessor {
  constructor(
    private readonly repository: PushRepository,
    private readonly levels: NotificationLevelRepository,
    private readonly presence: PresenceConnection,
    private readonly producer: PushProducer,
    private readonly sender: PushSender,
    private readonly marks: PushMarks,
    private readonly metrics: MetricsService,
  ) {
    super();
  }

  process(job: Job<PushMessageJob>): Promise<PushReport | null> {
    return this.deliver(job.data.messageId);
  }

  /** `lateFor`: the one recipient of a late job. */
  protected async deliver(messageId: string, lateFor?: string): Promise<PushReport | null> {
    if (!this.sender.enabled) return null;
    const message = await this.repository.findMessage(messageId);
    if (!message || message.channel.archived) return null;
    // The wait for somebody online is ours, not lateness.
    const maxAge = PUSH_MAX_AGE_MS + (lateFor === undefined ? 0 : PUSH_ONLINE_DELAY_MS);
    if (Date.now() - message.createdAt.getTime() > maxAge) return null;
    // Who has no device to push to costs no further reads, no job and no count.
    const recipients = await this.sender.reachable(
      lateFor === undefined ? await this.recipients(message) : [lateFor],
    );
    if (recipients.length === 0) return null;

    // Before the facts: a slow Redis must not make them old.
    const online = lateFor === undefined ? await this.online(recipients) : new Set<string>();
    const [facts, levels] = await Promise.all([
      this.repository.findFacts(message, recipients),
      this.levels.findMany(recipients, message.channelId),
    ]);
    const now = new Date();
    const sendNow: string[] = [];
    const sendLater: string[] = [];
    for (const userId of recipients) {
      const known = facts.get(userId);
      const level = levels.get(userId) ?? DEFAULT_NOTIFICATION_LEVEL;
      const decision = shouldPush(known ? { ...known, level } : null, now);
      if (!decision.send) {
        this.count(message, userId, 'skip', decision.reason);
      } else if (online.has(userId)) {
        sendLater.push(userId);
        this.count(message, userId, 'delay', 'online');
      } else {
        sendNow.push(userId);
        this.count(message, userId, 'send', lateFor === undefined ? 'offline' : 'still_unread');
      }
    }

    // Side by side: neither a slow push service nor a failed send costs the others their job.
    const queued = Promise.all(
      sendLater.map((userId) => this.producer.recipientOnline(message.id, userId)),
    );
    try {
      const report = await this.sender.sendToUsers(sendNow, messagePayload(message));
      await this.marks.pushed(report.reached, message.channelId, new Date());
      return report;
    } finally {
      await queued;
    }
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

  /** Who of them is online. Unknown counts as offline: a push at once is better than none. */
  private async online(userIds: string[]): Promise<Set<string>> {
    try {
      return new Set(await this.presence.run((store) => store.online(userIds)));
    } catch (error) {
      this.logger.warn(
        `Presence unknown, pushing at once: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return new Set();
    }
  }

  private count(
    message: PushMessage,
    userId: string,
    decision: 'send' | 'delay' | 'skip',
    reason: PushSkipReason | 'offline' | 'online' | 'still_unread',
  ): void {
    this.metrics.pushDecisions.inc({ decision, reason });
    this.logger.debug(`Push of message ${message.id} to user ${userId}: ${decision} (${reason})`);
  }
}

/**
 * The `push.late` queue (UL-724): the second look at a message for one recipient who was online at the
 * first. Its jobs run once too. One that waited out a rollback is dropped by its age.
 */
@Processor(QUEUES.pushLate, { concurrency: 10, maxStalledCount: 0 })
export class PushLateProcessor extends PushMessageProcessor {
  override process(job: Job<PushLateJob>): Promise<PushReport | null> {
    return this.deliver(job.data.messageId, job.data.userId);
  }
}
