import type { JobsOptions } from 'bullmq';
import { z } from 'zod';
import { type DeliveryPlan, planDelivery } from '../quiet-time.js';
import { toWorkHours } from '../work-hours.service.js';

/**
 * Jobs of `notify.deliver`: the outbox events of a new notification and of changed quiet time, and the
 * sweep of deliveries whose job is lost.
 */
export const DELIVER_CREATED_JOB = 'created';
export const DELIVER_RESCHEDULE_JOB = 'reschedule';
export const DELIVER_SWEEP_JOB = 'sweep';
/** The only job of `telegram.send`. */
export const TELEGRAM_SEND_JOB = 'send';

export const TelegramSendJobSchema = z.object({ notificationId: z.uuid() });
export type TelegramSendJob = z.infer<typeof TelegramSendJobSchema>;

/**
 * News this late is not sent any more: after a long outage the center has it, a phone need not ring.
 * Counted from `send_after`, so quiet time is never lateness (UL-358).
 */
export const DELIVERY_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * How far apart the held messages of one person are sent when quiet time ends (UL-358). Telegram allows
 * about one message a second in a chat: a whole night at once would be refused, and a refusal costs a
 * try. The same step parts messages that wait for their place in the chat (`TelegramPace`, UL-357).
 */
export const HELD_SPACING_MS = 1_500;

/** The settings quiet time is decided on, as they are stored. */
export interface QuietSettings {
  dndUntil: Date | null;
  tz: string;
  workHours: unknown;
}

/** Whether a message may leave at `now`, and when it may if not (docs/notifications.md A6). */
export function planSend({ dndUntil, tz, workHours }: QuietSettings, now: Date): DeliveryPlan {
  return planDelivery({ dndUntil, tz, workHours: toWorkHours(workHours) }, now);
}

export function sameSettings(a: QuietSettings, b: QuietSettings): boolean {
  return (
    a.dndUntil?.getTime() === b.dndUntil?.getTime() &&
    a.tz === b.tz &&
    JSON.stringify(a.workHours) === JSON.stringify(b.workHours)
  );
}

/** `-`, not `:`: BullMQ refuses a custom id with a colon. */
export function telegramJobId(notificationId: string): string {
  return `tg-${notificationId}`;
}

const SEND_ATTEMPTS = 5;
const FIRST_BACKOFF_MS = 5_000;
/**
 * The longest a job sleeps between two tries. One that was put to sleep for longer waits for the end of
 * quiet time: that tells the two apart, and only the second may be woken (UL-358).
 */
export const LONGEST_BACKOFF_MS = FIRST_BACKOFF_MS * 2 ** (SEND_ATTEMPTS - 2);

/**
 * The id keeps one job per notification while it waits. Finished jobs are removed at once: a kept one
 * would make a later `add` with its id a no-op, and the row, not the job, remembers what was sent.
 */
export function telegramJobOptions(notificationId: string): JobsOptions {
  return {
    jobId: telegramJobId(notificationId),
    attempts: SEND_ATTEMPTS,
    backoff: { type: 'exponential', delay: FIRST_BACKOFF_MS },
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
  | 'no_bot'
  /** Telegram refused the chat for good: the bot is blocked, or the chat is gone (UL-357). */
  | 'blocked';

/**
 * Why a delivery failed. `unknown_outcome`: a call was started and nobody knows how it ended, so it is
 * never made again. `gave_up`: refused until the last try, or waiting for longer than a day.
 * `rejected`: Telegram will not take this message, however often it is asked (UL-357).
 */
export type FailReason = 'unknown_outcome' | 'gave_up' | 'rejected';
