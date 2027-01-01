import { Processor } from '@nestjs/bullmq';
import { DelayedError, type Job, RateLimitError } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { TelegramLinkService } from '../../telegram/telegram-link.service.js';
import { TelegramSender } from '../../telegram/telegram-sender.js';
import {
  DELIVERY_MAX_AGE_MS,
  HELD_SPACING_MS,
  planSend,
  type QuietSettings,
  type SkipReason,
  type TelegramSendJob,
  TelegramSendJobSchema,
} from './delivery.js';
import { DeliveryScheduleService } from './delivery-schedule.service.js';
import { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import { TelegramMessageService } from './telegram-message.service.js';
import { TELEGRAM_LIMITER, TelegramPace } from './telegram-pace.js';

/** How often one run starts over because something changed right before the claim. */
const MAX_PASSES = 5;

export type TelegramSendResult =
  'sent' | 'skipped' | 'done' | 'unknown_outcome' | 'gave_up' | 'rejected';

/**
 * The `telegram.send` queue (UL-356): one Telegram message for one notification, at most.
 *
 * Everything is read and decided first; then the row is claimed (PENDING → SENDING) and the call is
 * made at once. So a run that died before the claim is simply repeated, and one that finds SENDING
 * knows that a call was started and lost its end: it is not made again. The center still has the
 * notification, and a message that comes twice is the worse mistake.
 *
 * In quiet time the job goes back to sleep without spending a try (UL-358). That is decided on settings
 * the claim compares again, so a "do not disturb" switched on in between keeps the message in.
 *
 * Every call needs a turn of `TelegramPace`, which all workers share (UL-357). Without one the job goes
 * back to the queue, unclaimed and without spending a try, and the next run decides everything again. So
 * a message that waited is not sent in quiet time, nor after its day.
 *
 * Only a call that surely delivered nothing is tried again, and none to a chat that is closed to the bot:
 * that link is removed. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.telegramSend, { concurrency: 5, limiter: TELEGRAM_LIMITER })
export class TelegramSendProcessor extends QueueProcessor {
  constructor(
    private readonly deliveries: NotificationDeliveryRepository,
    private readonly messages: TelegramMessageService,
    private readonly sender: TelegramSender,
    private readonly schedules: DeliveryScheduleService,
    private readonly pace: TelegramPace,
    private readonly links: TelegramLinkService,
  ) {
    super();
  }

  async process(
    job: Job<TelegramSendJob, TelegramSendResult>,
    token?: string,
  ): Promise<TelegramSendResult> {
    const { notificationId } = TelegramSendJobSchema.parse(job.data);
    const delivery = await this.deliveries.find(notificationId);
    if (delivery?.state === 'SENDING') return this.unknown(notificationId, 'interrupted');
    if (delivery?.state !== 'PENDING') return 'done';
    if (!this.sender.enabled) return this.skip(notificationId, 'no_bot');
    if (Date.now() - delivery.sendAfter.getTime() > DELIVERY_MAX_AGE_MS) {
      return this.skip(notificationId, 'too_old');
    }

    const { userId, sendAfter } = delivery;
    let turnIn: bigint | undefined;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const quiet = await this.deliveries.findQuietSettings(userId);
      if (quiet === null) return 'done'; // The row went with the person.
      const { external, sendAt } = planSend(quiet, new Date());
      // Before the reasons to skip: a chat or a right that is missing now may be back by then.
      if (external === 'deferred') return this.hold(job, token, userId, quiet, sendAt);

      const message = await this.messages.compose(notificationId);
      if ('skip' in message) return this.skip(notificationId, message.skip);
      if (turnIn !== message.chatId) {
        const turn = await this.pace.take(message.chatId);
        // BullMQ puts the job back among the waiting ones and counts no try.
        if (turn.kind === 'paused') throw new RateLimitError();
        if (turn.kind === 'busy') return this.queueUp(job, token, userId, sendAfter, turn.ms);
        turnIn = message.chatId;
      }
      // The working day may have ended meanwhile.
      if (planSend(quiet, new Date()).external === 'deferred') continue;
      const startedAt = new Date();
      // Nothing between the claim and the call: what fails before the claim is safe to repeat.
      if (await this.deliveries.claim(notificationId, message.chatId, quiet)) {
        return this.call(job, message, startedAt);
      }
      // Another worker's row, or something changed since: then the next pass finds out what.
      if ((await this.deliveries.find(notificationId))?.state !== 'PENDING') return 'done';
    }
    // BullMQ tries again, and after the last try the sweep does.
    throw new Error('The delivery changed again and again before it could be sent');
  }

  /** The one call of a claimed row, and what its answer makes of the row. */
  private async call(
    job: Job<TelegramSendJob, TelegramSendResult>,
    { chatId, text }: { chatId: bigint; text: string },
    startedAt: Date,
  ): Promise<TelegramSendResult> {
    const { notificationId } = job.data;
    this.pace.began(chatId);
    const outcome = await this.sender.send(chatId, text);

    switch (outcome.kind) {
      case 'sent':
        await this.deliveries.sent(notificationId);
        return 'sent';
      case 'unknown':
        return this.unknown(notificationId, outcome.reason);
      case 'paused':
        this.logger.warn(
          `Telegram delivery ${notificationId}: the bot has to pause for ${String(outcome.ms)} ms`,
        );
        // The row first: a worker that dies in between leaves a message that is simply sent later.
        try {
          await this.deliveries.putBack(notificationId);
        } finally {
          await this.pace.pause(outcome.ms);
        }
        throw new RateLimitError();
      case 'gone': {
        // Not a link made since: the person may have come back while the call was open.
        const unlinked = await this.links.unlinkChat(chatId, startedAt);
        await this.deliveries.blocked(notificationId);
        const link = unlinked ? 'unlinked' : 'the link had changed already';
        this.logger.log(`Telegram delivery ${notificationId}, ${link}: ${outcome.reason}`);
        return 'skipped';
      }
      case 'rejected':
        await this.deliveries.rejected(notificationId);
        this.logger.error(`Telegram delivery ${notificationId} rejected: ${outcome.reason}`);
        return 'rejected';
      case 'refused':
        if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
          await this.deliveries.fail(notificationId, 'gave_up');
          this.logger.warn(`Telegram delivery ${notificationId} gave up: ${outcome.reason}`);
          return 'gave_up';
        }
        await this.deliveries.putBack(notificationId);
        // BullMQ tries again. The message is ours: it is logged and kept in Redis.
        throw new Error(`Telegram did not take the message: ${outcome.reason}`);
    }
  }

  /**
   * A message has just gone to this chat: sleeps for a place of its own behind the older ones that are
   * due, so many of them do not all come back to find one free turn. The row keeps its time: this wait
   * is lateness, and the age cap counts it.
   */
  private async queueUp(
    job: Job<TelegramSendJob, TelegramSendResult>,
    token: string | undefined,
    userId: string,
    sendAfter: Date,
    busyMs: number,
  ): Promise<never> {
    const now = new Date();
    const ahead = await this.deliveries.countAhead(job.data.notificationId, userId, sendAfter, now);
    await job.moveToDelayed(now.getTime() + busyMs + ahead * HELD_SPACING_MS, token);
    throw new DelayedError();
  }

  /** Sleeps until quiet time is over. The row first: the sweep and the age cap go by it. */
  private async hold(
    job: Job<TelegramSendJob, TelegramSendResult>,
    token: string | undefined,
    userId: string,
    quiet: QuietSettings,
    until: Date,
  ): Promise<'done'> {
    const { notificationId } = job.data;
    const sendAfter = await this.deliveries.hold(notificationId, userId, until);
    if (sendAfter === null) return 'done';
    await job.moveToDelayed(sendAfter.getTime(), token);
    // The job sleeps already: a failure from here on would not run it again. A job that does run again
    // looks instead, or this one could sleep until an end that was taken back.
    const failed = (what: string) => (error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Telegram delivery ${notificationId}: ${what} (${why})`);
    };
    try {
      await this.schedules.recheckHeld(notificationId, sendAfter, userId, quiet);
    } catch (error) {
      failed('quiet time not checked again, left to a job')(error);
      await this.schedules.rescheduleLater(userId).catch(failed('that job was not added'));
    }
    throw new DelayedError();
  }

  private async skip(notificationId: string, reason: SkipReason): Promise<'skipped'> {
    await this.deliveries.skip(notificationId, reason);
    this.logger.log(`Telegram delivery ${notificationId} skipped: ${reason}`);
    return 'skipped';
  }

  private async unknown(notificationId: string, reason: string): Promise<'unknown_outcome'> {
    if (await this.deliveries.fail(notificationId, 'unknown_outcome')) {
      this.logger.warn(`Telegram delivery ${notificationId}, outcome unknown: ${reason}`);
    }
    return 'unknown_outcome';
  }
}
