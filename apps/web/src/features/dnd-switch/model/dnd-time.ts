import { TZDate } from '@date-fns/tz';

/**
 * Wall time of the "until a time" field (`<input type="datetime-local">`, `YYYY-MM-DDTHH:mm`) read
 * in the user's profile zone, not the browser's: the header shows the end in that zone too, so
 * what is typed is what is shown. Returns the UTC moment as ISO 8601, or null for a value that is
 * not a full date and time.
 */
export function wallTimeToIso(value: string, tz: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new TZDate(year, month - 1, day, hour, minute, 0, 0, tz);
  return Number.isNaN(date.getTime()) ? null : new Date(date.getTime()).toISOString();
}

const pad = (value: number) => String(value).padStart(2, '0');

/** A moment as the `datetime-local` value of the zone `tz`: the field's default and bounds. */
export function isoToWallTime(moment: Date, tz: string): string {
  const local = new TZDate(moment.getTime(), tz);
  return (
    `${String(local.getFullYear())}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}` +
    `T${pad(local.getHours())}:${pad(local.getMinutes())}`
  );
}

/** Whether two moments fall on the same calendar day of the zone `tz`. */
export function isSameDayIn(a: Date, b: Date, tz: string): boolean {
  const left = new TZDate(a.getTime(), tz);
  const right = new TZDate(b.getTime(), tz);
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

/** The end as the API reports it, or null when it is off or has passed by `now`. */
export function activeUntil(until: string | null | undefined, now: Date): Date | null {
  if (!until) return null;
  const end = new Date(until);
  return end.getTime() > now.getTime() ? end : null;
}
