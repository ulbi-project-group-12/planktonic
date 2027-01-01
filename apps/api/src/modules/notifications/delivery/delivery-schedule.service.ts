import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { OUTBOX_EVENTS, type QuietTimeChangedPayload } from '../../../core/outbox/outbox-events.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import {
  DELIVER_RESCHEDULE_JOB,
  LONGEST_BACKOFF_MS,
  planSend,
  type QuietSettings,
  sameSettings,
  TELEGRAM_SEND_JOB,
  type TelegramSendJob,
  telegramJobId,
  telegramJobOptions,
} from './delivery.js';
import {
  NotificationDeliveryRepository,
  type OverdueDelivery,
} from './notification-delivery.repository.js';

/**
 * When the `telegram.send` jobs run (UL-358). A message held by quiet time is a delayed job, and the
 * row says until when: `send_after` is always written first, as the sweep and the age cap go by it.
 *
 * A job that wakes too early does no harm: `telegram.send` checks quiet time itself. What this class is
 * for is a job that would sleep too long, after quiet time was cleared or shortened. Whoever puts a job
 * to sleep reads the settings again afterwards: either it sees the change, or the change came later and
 * its own `reschedule` finds the job asleep. A run that died between the row and the job is made good by
 * its repeat, or by the sweep: the row says "now" and the job still sleeps for longer than any backoff.
 */
@Injectable()
export class DeliveryScheduleService {
  constructor(
    private readonly deliveries: NotificationDeliveryRepository,
    @InjectQueue(QUEUES.telegramSend) private readonly sends: Queue<TelegramSendJob>,
    @InjectQueue(QUEUES.notifyDeliver) private readonly queue: Queue,
  ) {}

  /** Adds the job of a row, to run at `sendAfter`. Does nothing when it has one. */
  async enqueue(notificationId: string, sendAfter?: Date): Promise<void> {
    const delay = sendAfter === undefined ? 0 : msUntil(sendAfter);
    await this.sends.add(
      TELEGRAM_SEND_JOB,
      { notificationId },
      { ...telegramJobOptions(notificationId), ...(delay > 0 && { delay }) },
    );
  }

  /** Moves what the person's quiet time holds to where it ends now, earlier or later. */
  async reschedule(userId: string): Promise<void> {
    let settings = await this.deliveries.findQuietSettings(userId);
    while (settings !== null) {
      const now = new Date();
      const { sendAt } = planSend(settings, now);
      for (const { notificationId, sendAfter, held } of await this.deliveries.moveHeld(
        userId,
        sendAt,
        now,
      )) {
        if (held) await this.move(notificationId, sendAfter);
        else await this.wakeSleeper({ notificationId, sendAfter });
      }
      // Of two of these at once the one with older settings may have been the last to move a job.
      const latest = await this.deliveries.findQuietSettings(userId);
      if (latest === null || sameSettings(settings, latest)) return;
      settings = latest;
    }
  }

  /** After a job was put to sleep by the settings `used`: moves it when they changed meanwhile. */
  async recheck(userId: string, used: QuietSettings): Promise<void> {
    const latest = await this.deliveries.findQuietSettings(userId);
    if (latest === null || sameSettings(used, latest)) return;
    await this.reschedule(userId);
  }

  /**
   * The same for the send step, whose own job could not be moved while it was active: the row may have got
   * another time since `sendAfter`. The row first: if it moves on after this read, so did the settings, or
   * a `reschedule` finds the job asleep.
   */
  async recheckHeld(
    notificationId: string,
    sendAfter: Date,
    userId: string,
    used: QuietSettings,
  ): Promise<void> {
    const row = await this.deliveries.find(notificationId);
    if (row?.state === 'PENDING' && row.sendAfter.getTime() !== sendAfter.getTime()) {
      await this.move(notificationId, row.sendAfter);
    }
    await this.recheck(userId, used);
  }

  /**
   * Leaves a `reschedule` to a job of its own, repeated like the one of an event: for a caller whose own
   * job will not run again soon. It lives in the Redis that has just taken the sleeping job.
   */
  async rescheduleLater(userId: string): Promise<void> {
    const data: QuietTimeChangedPayload = { userId };
    const { options } = OUTBOX_EVENTS['quiet_time.changed'];
    await this.queue.add(DELIVER_RESCHEDULE_JOB, data, options);
  }

  /**
   * For a row whose time has come: wakes its job if that still sleeps until an older end of quiet time.
   * One between two tries is left alone, and so is one that waits for its place in the chat (UL-357):
   * its last run began when the row was due already, and quiet time always names a later moment than
   * the run it ends. True when it was woken.
   */
  async wakeSleeper({ notificationId, sendAfter }: OverdueDelivery): Promise<boolean> {
    const job = await this.sends.getJob(telegramJobId(notificationId));
    if (job === undefined || job.delay <= LONGEST_BACKOFF_MS) return false;
    if ((job.processedOn ?? 0) > sendAfter.getTime() || !(await job.isDelayed())) return false;
    await this.move(notificationId, new Date());
    return true;
  }

  private async move(notificationId: string, sendAfter: Date): Promise<void> {
    const job = await this.sends.getJob(telegramJobId(notificationId));
    // Lost with Redis, or not added yet by the deliver step, whose own `add` then does nothing.
    if (job === undefined) return this.enqueue(notificationId, sendAfter);
    try {
      await job.changeDelay(msUntil(sendAfter));
    } catch {
      // Waiting, active or over: it checks quiet time by itself, or did. If it went to sleep this very
      // moment, or Redis did not answer, the second try tells.
      if (await job.isDelayed()) await job.changeDelay(msUntil(sendAfter));
    }
  }
}

function msUntil(at: Date): number {
  return Math.max(0, at.getTime() - Date.now());
}
