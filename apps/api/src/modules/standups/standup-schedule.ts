import { standupCronPattern } from '@app/contracts';

/** The job name of the scheduler's jobs; the scheduler id carries the configuration. */
export const STANDUP_REMIND_JOB = 'remind';

/** Data of a `standup.remind` job: only the id, so a job never carries a stale schedule. */
export interface StandupRemindJob {
  configId: string;
}

/**
 * The Job Scheduler of one configuration. One id per configuration, so `upsertJobScheduler`
 * replaces the schedule instead of adding a second one, however many times it is saved or
 * however many api instances save it (UL-371).
 */
export function standupSchedulerId(configId: string): string {
  return `standup:${configId}`;
}

/** BullMQ repeat options: the cron pattern runs in the configuration's IANA zone (`tz`). */
export function standupRepeatOptions(config: { localTime: string; days: number[]; tz: string }) {
  return { pattern: standupCronPattern(config.localTime, config.days), tz: config.tz };
}

function zonedParts(at: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? '';
  return { year: part('year'), month: part('month'), day: part('day'), weekday: part('weekday') };
}

/**
 * The calendar date of `at` in the configuration's zone, `YYYY-MM-DD`. 09:00 in Vladivostok on
 * 10 December is 23:00 UTC on 9 December: the run belongs to the 10th, not to the server's day.
 */
export function standupLocalDate(at: Date, tz: string): string {
  const { year, month, day } = zonedParts(at, tz);
  return `${year}-${month}-${day}`;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** The ISO weekday (1 = Monday … 7 = Sunday) of `at` in the zone. */
export function standupLocalWeekday(at: Date, tz: string): number {
  const weekday = WEEKDAYS[zonedParts(at, tz).weekday];
  if (weekday === undefined) throw new RangeError(`No weekday for ${at.toISOString()} in ${tz}`);
  return weekday;
}

/**
 * The moment a scheduler job was due. BullMQ writes the cron instant into `opts.prevMillis` of
 * every job a Job Scheduler creates; `timestamp` is only when the job was created (the save, or
 * the start of the previous run) and `delay` is zeroed once the job is promoted. A job added by
 * hand (a test, an admin) has no `prevMillis` and counts from the moment it started.
 */
export function scheduledAt(
  job: { opts: { prevMillis?: number }; processedOn?: number },
  now: () => number = Date.now,
): Date {
  return new Date(job.opts.prevMillis ?? job.processedOn ?? now());
}

/**
 * Retries of a failed run (a database blip at 09:00): the next scheduled job is tomorrow's, so
 * without them the day would be lost. Safe because the run is idempotent per day, and dated by
 * `prevMillis`, which a retry keeps.
 */
export const STANDUP_REMIND_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;
