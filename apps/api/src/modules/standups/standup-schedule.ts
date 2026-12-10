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
 * The moment a scheduler job was due: when it was created plus its delay. A worker that picks it
 * up late (a restart, a backlog) still dates the run by the schedule, not by the clock.
 */
export function scheduledAt(job: { timestamp: number; delay?: number }): Date {
  return new Date(job.timestamp + (job.delay ?? 0));
}
