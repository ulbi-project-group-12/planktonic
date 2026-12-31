import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { TelegramSender } from '../../telegram/telegram-sender.js';
import {
  DELIVERY_MAX_AGE_MS,
  type SkipReason,
  type TelegramSendJob,
  TelegramSendJobSchema,
} from './delivery.js';
import { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import { TelegramMessageService } from './telegram-message.service.js';

export type TelegramSendResult = 'sent' | 'skipped' | 'done' | 'unknown_outcome' | 'gave_up';

/**
 * The `telegram.send` queue (UL-356): one Telegram message for one notification, at most.
 *
 * Everything is read and decided first; then the row is claimed (PENDING → SENDING) and the call is
 * made at once. So a run that died before the claim is simply repeated, and one that finds SENDING
 * knows that a call was started and lost its end: it is not made again. The center still has the
 * notification, and a message that comes twice is the worse mistake.
 *
 * Only a call that surely delivered nothing is tried again. A provider of `WorkerModule` only.
 */
// One at a time: the pace Telegram allows is the matter of UL-357.
@Processor(QUEUES.telegramSend, { concurrency: 1 })
export class TelegramSendProcessor extends QueueProcessor {
  constructor(
    private readonly deliveries: NotificationDeliveryRepository,
    private readonly messages: TelegramMessageService,
    private readonly sender: TelegramSender,
  ) {
    super();
  }

  async process(job: Job<TelegramSendJob, TelegramSendResult>): Promise<TelegramSendResult> {
    const { notificationId } = TelegramSendJobSchema.parse(job.data);
    const delivery = await this.deliveries.find(notificationId);
    if (delivery?.state === 'SENDING') return this.unknown(notificationId, 'interrupted');
    if (delivery?.state !== 'PENDING') return 'done';
    if (!this.sender.enabled) return this.skip(notificationId, 'no_bot');
    if (Date.now() - delivery.sendAfter.getTime() > DELIVERY_MAX_AGE_MS) {
      return this.skip(notificationId, 'too_old');
    }

    const message = await this.messages.compose(notificationId);
    if ('skip' in message) return this.skip(notificationId, message.skip);
    // Nothing between the claim and the call: what fails before the claim is safe to repeat.
    if (!(await this.deliveries.claim(notificationId, message.chatId))) {
      // Another worker's row, or something changed since: then compose says what. A skip moves only a
      // PENDING row, and one that is still to be sent (a new chat) is queued again by the sweep.
      const now = await this.messages.compose(notificationId);
      return 'skip' in now ? this.skip(notificationId, now.skip) : 'done';
    }
    const outcome = await this.sender.send(message.chatId, message.text);

    switch (outcome.kind) {
      case 'sent':
        await this.deliveries.sent(notificationId);
        return 'sent';
      case 'unknown':
        return this.unknown(notificationId, outcome.reason);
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
