import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import {
  type NotificationCreatedPayload,
  NotificationCreatedPayloadSchema,
  QuietTimeChangedPayloadSchema,
} from '../../../core/outbox/outbox-events.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { TelegramSender } from '../../telegram/telegram-sender.js';
import {
  DELIVER_CREATED_JOB,
  DELIVER_RESCHEDULE_JOB,
  DELIVER_SWEEP_JOB,
  DELIVERY_MAX_AGE_MS,
  planSend,
  type TelegramSendJob,
  telegramJobId,
} from './delivery.js';
import { DeliveryScheduleService } from './delivery-schedule.service.js';
import {
  NotificationDeliveryRepository,
  type OverdueDelivery,
} from './notification-delivery.repository.js';
import { isTelegramType } from './telegram-texts.js';

export const DELIVERY_SWEEP_SCHEDULER_ID = 'notification-delivery-sweep';
export const DELIVERY_SWEEP_EVERY_MS = 60_000;
/** How often the worker registers the scheduler again: Redis may have lost it with the jobs. */
export const DELIVERY_SWEEP_RESCHEDULE_MS = 10 * 60_000;
/** Longer than a call to Telegram and the steps around it, so a sweep never meets a healthy one. */
export const DELIVERY_SWEEP_GRACE_MS = 2 * 60_000;
/** Rows of one page, and the most one sweep looks at. */
export const DELIVERY_SWEEP_PAGE = 200;
export const DELIVERY_SWEEP_MAX_ROWS = 10_000;

/** The states of a job that will not run by itself again. */
const LOST_STATES: ReadonlySet<string> = new Set(['failed', 'completed', 'unknown']);

/**
 * The `notify.deliver` queue (UL-356): which channels outside the app carry a new notification, and
 * when: in quiet time the message waits for its end (UL-358), the row in the center never does. Today
 * that is Telegram, for the types that have a text there and people who linked a chat; anything else
 * leaves no row. Whether to send is decided again by `telegram.send`, right before the call.
 *
 * - `created`, a `notification.created` outbox event: the delivery row, then its job. The job is
 *   added also when the row exists already, so a run that died between the two is made good by its
 *   repeat; the id of the job makes a second `add` a no-op.
 * - `reschedule`, a `quiet_time.changed` outbox event: the person's held messages move to the new end.
 * - `sweep`, every minute: puts back the job of a waiting row that has none, wakes one that sleeps
 *   although the row is due, ends rows left in SENDING, and gives up those a day late. For a Redis that lost its jobs, and for a job that
 *   BullMQ failed by itself.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.notifyDeliver)
export class NotificationDeliveryProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deliveries: NotificationDeliveryRepository,
    private readonly sender: TelegramSender,
    private readonly schedules: DeliveryScheduleService,
    @InjectQueue(QUEUES.notifyDeliver) private readonly queue: Queue,
    @InjectQueue(QUEUES.telegramSend) private readonly sends: Queue<TelegramSendJob>,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.schedule();
    this.timer = setInterval(() => {
      this.schedule();
    }, DELIVERY_SWEEP_RESCHEDULE_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case DELIVER_CREATED_JOB:
        return this.deliver(NotificationCreatedPayloadSchema.parse(job.data));
      case DELIVER_RESCHEDULE_JOB:
        return this.schedules.reschedule(QuietTimeChangedPayloadSchema.parse(job.data).userId);
      case DELIVER_SWEEP_JOB:
        return this.sweep();
      default:
        throw new Error(`Unknown job ${job.name}`);
    }
  }

  private async deliver({ notificationId }: NotificationCreatedPayload): Promise<void> {
    if (!this.sender.enabled) return;
    const row = await this.deliveries.findNotification(notificationId);
    if (row === null || !isTelegramType(row.type) || row.readAt !== null) return;
    if (row.user.telegramChatId === null || row.user.deactivatedAt !== null) return;
    // An event that waited for a release that knows it, or for a stopped worker.
    if (Date.now() - row.createdAt.getTime() > DELIVERY_MAX_AGE_MS) return;
    const { userId, user } = row;
    const delivery = await this.deliveries.open(notificationId, userId, planSend(user, new Date()));
    if (delivery?.state !== 'PENDING') return;
    await this.schedules.enqueue(notificationId, delivery.sendAfter);
    if (delivery.sendAfter.getTime() <= Date.now()) return;
    // Held. An older run may have opened the row by settings nobody knows any more.
    if (!delivery.created) return this.schedules.reschedule(userId);
    await this.schedules.recheck(userId, user);
  }

  private async sweep(): Promise<void> {
    const interrupted = await this.deliveries.failInterrupted(DELIVERY_SWEEP_GRACE_MS);
    const old = await this.deliveries.giveUpOld(DELIVERY_MAX_AGE_MS);
    let queued = 0;
    for await (const row of this.overdue()) {
      const { notificationId } = row;
      // The job is the proof, never the age: one between two tries or in a long queue is alive.
      const state = await this.sends.getJobState(telegramJobId(notificationId));
      if (state === 'delayed' && (await this.schedules.wakeSleeper(row))) queued += 1;
      if (!LOST_STATES.has(state)) continue;
      // A finished job keeps its id, and `add` would do nothing. Should another worker have queued it
      // again meanwhile, this takes that job and adds its own: one job either way.
      await this.sends.remove(telegramJobId(notificationId));
      await this.schedules.enqueue(notificationId);
      queued += 1;
    }
    if (interrupted + old + queued > 0) {
      this.logger.warn(
        `Telegram deliveries swept: ${String(queued)} queued again, ` +
          `${String(interrupted)} with an unknown outcome, ${String(old)} given up`,
      );
    }
  }

  /** Page after page, so a lost one is reached behind many that only wait their turn. */
  private async *overdue(): AsyncGenerator<OverdueDelivery> {
    let after: OverdueDelivery | undefined;
    for (let seen = 0; seen < DELIVERY_SWEEP_MAX_ROWS; seen += DELIVERY_SWEEP_PAGE) {
      const page = await this.deliveries.listOverdue(
        DELIVERY_SWEEP_GRACE_MS,
        DELIVERY_SWEEP_PAGE,
        after,
      );
      yield* page;
      if (page.length < DELIVERY_SWEEP_PAGE) return;
      after = page.at(-1);
    }
    this.logger.warn(
      `The sweep stopped after ${String(DELIVERY_SWEEP_MAX_ROWS)} waiting Telegram deliveries`,
    );
  }

  private schedule(): void {
    // Not awaited: startup must not wait for an unreachable Redis (AiRequestSweepProcessor).
    this.queue
      .upsertJobScheduler(
        DELIVERY_SWEEP_SCHEDULER_ID,
        { every: DELIVERY_SWEEP_EVERY_MS },
        { name: DELIVER_SWEEP_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the delivery sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }
}
