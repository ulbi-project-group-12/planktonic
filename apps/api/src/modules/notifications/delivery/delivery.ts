import type { JobsOptions } from 'bullmq';
import { z } from 'zod';

/** Jobs of `notify.deliver`: an outbox event, and the sweep of deliveries whose job is lost. */
export const DELIVER_CREATED_JOB = 'created';
export const DELIVER_SWEEP_JOB = 'sweep';
/** The only job of `telegram.send`. */
export const TELEGRAM_SEND_JOB = 'send';

export const TelegramSendJobSchema = z.object({ notificationId: z.uuid() });
export type TelegramSendJob = z.infer<typeof TelegramSendJobSchema>;

/** News this old is not sent any more: after a long outage the center has it, a phone need not ring. */
export const DELIVERY_MAX_AGE_MS = 24 * 60 * 60_000;

/** `-`, not `:`: BullMQ refuses a custom id with a colon. */
export function telegramJobId(notificationId: string): string {
  return `tg-${notificationId}`;
}

/**
 * The id keeps one job per notification while it waits. Finished jobs are removed at once: a kept one
 * would make a later `add` with its id a no-op, and the row, not the job, remembers what was sent.
 */
export function telegramJobOptions(notificationId: string): JobsOptions {
  return {
    jobId: telegramJobId(notificationId),
    attempts: 5,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: true,
    removeOnFail: true,
  };
}

/** Why a delivery ended without a message on purpose (docs/notifications.md A5). */
export type SkipReason =
  | 'read'
  | 'not_linked'
  | 'deactivated'
  | 'source_gone'
  | 'no_access'
  | 'outdated'
  | 'too_old'
  | 'no_template'
  | 'no_bot';

/**
 * Why a delivery failed. `unknown_outcome`: a call was started and nobody knows how it ended, so it is
 * never made again. `gave_up`: refused until the last try, or waiting for longer than a day.
 */
export type FailReason = 'unknown_outcome' | 'gave_up';
