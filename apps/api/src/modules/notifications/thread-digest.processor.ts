import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import type { ThreadRepliesNotificationPayload } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import type { ThreadReplyCreatedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  type CommittedNotification,
  NotificationEventsService,
} from './notification-events.service.js';
import { NotificationService } from './notification.service.js';
import {
  digestFor,
  THREAD_DIGEST_GRACE_MS,
  THREAD_DIGEST_JOB,
  THREAD_DIGEST_RETRIES,
  THREAD_DIGEST_WINDOW_MS,
  THREAD_REPLY_JOB,
  threadDedupeKey,
  type ThreadDigest,
  type ThreadDigestJobData,
  threadGroupKey,
} from './thread-digest.js';
import { ThreadDigestRepository } from './thread-digest.repository.js';

export interface ThreadDigestResult {
  created: number;
}

/**
 * The `notify.digest` queue (UL-347, docs/notifications.md "thread_replies"): replies in one thread
 * within 10 minutes become one notification per person.
 *
 * - `reply`, a `thread.reply.created` outbox event, adds the delayed `digest` job of the thread's
 *   window. BullMQ's deduplication in throttle mode (`ttl`, without `extend` and `replace`) drops the
 *   ones added while the window is open, and never moves its end.
 * - `digest` runs once the window is over and decides everything then: which replies still exist, who
 *   takes part in the thread, who may read the channel now, whom its level lets through, and what
 *   each of them has seen. Nobody is told twice about a reply: a mention went out by itself, and a
 *   later digest counts from where the last one ended.
 *   Digests of one thread run one at a time, each in one transaction (`withThreadLock`).
 *
 * At least once: a second run writes nothing (`threadDedupeKey`). A window whose job Redis lost is
 * made up for by the next one of the thread within the hour (`THREAD_DIGEST_LOOK_BACK_MS`). A
 * provider of `WorkerModule` only.
 */
@Processor(QUEUES.notifyDigest)
export class ThreadDigestProcessor extends QueueProcessor {
  constructor(
    @InjectQueue(QUEUES.notifyDigest) private readonly queue: Queue,
    private readonly notifications: NotificationService,
    private readonly repository: ThreadDigestRepository,
    private readonly access: AccessService,
    private readonly events: NotificationEventsService,
  ) {
    super();
  }

  async process(job: Job): Promise<ThreadDigestResult> {
    switch (job.name) {
      case THREAD_REPLY_JOB:
        await this.openWindow(job.data as ThreadReplyCreatedPayload);
        return { created: 0 };
      case THREAD_DIGEST_JOB:
        return { created: await this.closeWindow(job.data as ThreadDigestJobData) };
      default:
        throw new Error(`Unknown job ${job.name}`);
    }
  }

  private async openWindow({ rootMessageId, replyId }: ThreadReplyCreatedPayload): Promise<void> {
    const data: ThreadDigestJobData = { rootMessageId, firstReplyId: replyId };
    await this.queue.add(THREAD_DIGEST_JOB, data, {
      delay: THREAD_DIGEST_WINDOW_MS + THREAD_DIGEST_GRACE_MS,
      deduplication: { id: threadGroupKey(rootMessageId), ttl: THREAD_DIGEST_WINDOW_MS },
      ...THREAD_DIGEST_RETRIES,
    });
  }

  private async closeWindow({ rootMessageId, firstReplyId }: ThreadDigestJobData): Promise<number> {
    // Filled inside the transaction, announced only after it: `withThreadLock` resolves once the
    // rows are committed, while a rollback rejects it — and `publishNew` below is never reached,
    // so a client never hears of a row that does not exist (UL-342).
    const committed: CommittedNotification[] = [];
    const created = await this.repository.withThreadLock(rootMessageId, async (tx) => {
      const thread = await this.repository.readThread(tx, rootMessageId, firstReplyId);
      if (thread === null) return 0;
      const { channelId, workspaceId, replies } = thread;
      const digests = new Map<string, ThreadDigest>();
      for (const recipient of await this.repository.recipients(tx, rootMessageId, thread)) {
        const digest = digestFor(recipient, replies);
        if (digest !== null) digests.set(recipient.userId, digest);
      }
      const levels = await this.notifications.channelLevels(channelId, [...digests.keys()], tx);
      // Last before the inserts (rule A5): access lost while the rest was read counts.
      const readers = await this.access.filterChannelReaders(channelId, [...digests.keys()], tx);
      let created = 0;
      for (const userId of readers) {
        const digest = digests.get(userId);
        if (digest === undefined) continue;
        const payload: ThreadRepliesNotificationPayload = { channelId, rootMessageId, ...digest };
        const dedupeKey = threadDedupeKey(rootMessageId, digest.firstReplyId);
        const outcome = await this.notifications.notify(
          {
            userId,
            // Several people may have replied; `digestFor` never counts the recipient's own (A1).
            actorId: null,
            workspaceId,
            type: 'thread_replies',
            entityType: 'MESSAGE',
            entityId: rootMessageId,
            payload,
            dedupeKey,
            groupKey: threadGroupKey(rootMessageId),
            channelId,
          },
          levels,
          tx,
        );
        if (outcome === 'created') {
          created += 1;
          committed.push({ userId, dedupeKey });
        }
      }
      return created;
    });
    await this.events.publishNew(committed);
    return created;
  }
}
