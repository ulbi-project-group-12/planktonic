import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { MentionNotificationPayload } from '@app/contracts';
import type { MentionCreatedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  type CommittedNotification,
  NotificationEventsService,
} from './notification-events.service.js';
import { NotificationService, type NotifyOutcome } from './notification.service.js';
import { NotificationsRepository } from './notifications.repository.js';

export interface MentionNotificationResult {
  created: number;
}

/**
 * The `notify.mention` queue (UL-341): a `mention.created` outbox event becomes one `mention`
 * notification per person it names (docs/notifications.md). The author is never one (rule A1).
 * Someone the message no longer mentions when the job runs (an edit dropped them, or the message
 * was deleted, which removes its `mentions` rows) gets nothing, and neither does someone who set
 * the channel to "nothing" (rule A4).
 *
 * At least once: a job may run twice, and `dedupeKey = mention:<messageId>` makes the second run
 * write nothing. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.notifyMention)
export class MentionNotificationProcessor extends QueueProcessor {
  constructor(
    private readonly notifications: NotificationService,
    private readonly repository: NotificationsRepository,
    private readonly events: NotificationEventsService,
  ) {
    super();
  }

  async process(
    job: Job<MentionCreatedPayload, MentionNotificationResult>,
  ): Promise<MentionNotificationResult> {
    const { messageId, channelId, workspaceId, parentId, authorId, recipients } = job.data;
    const mentioned = await this.repository.stillMentioned(
      messageId,
      recipients.map(({ userId }) => userId),
    );
    const notified = recipients.filter(({ userId }) => mentioned.has(userId));
    // One query for everyone: `@channel` in a large channel names hundreds of people.
    const levels = await this.notifications.channelLevels(
      channelId,
      notified.map(({ userId }) => userId),
    );
    const failures: unknown[] = [];
    const committed: CommittedNotification[] = [];
    for (const { userId, kind } of notified) {
      const payload: MentionNotificationPayload = {
        channelId,
        messageId,
        parentId,
        authorId,
        kind,
      };
      const dedupeKey = `mention:${messageId}`;
      try {
        const outcome: NotifyOutcome = await this.notifications.notify(
          {
            userId,
            actorId: authorId,
            workspaceId,
            type: 'mention',
            entityType: 'MESSAGE',
            entityId: messageId,
            payload,
            dedupeKey,
            channelId,
          },
          levels,
        );
        if (outcome === 'created') committed.push({ userId, dedupeKey });
      } catch (error) {
        failures.push(error);
      }
    }
    // Every insert above committed on its own (no caller transaction), so the loop's end is
    // after the commit: the announcements go out for rows the database really holds (UL-342).
    // Also when others failed: the retry sees these rows as duplicates and would not announce them.
    await this.events.publishNew(committed);
    if (failures.length > 0) {
      // The job is retried; the dedupe key keeps the ones already written from repeating.
      throw new AggregateError(
        failures,
        `Message ${messageId}: ${String(failures.length)} of ${String(notified.length)} notifications failed`,
      );
    }
    return { created: committed.length };
  }
}
