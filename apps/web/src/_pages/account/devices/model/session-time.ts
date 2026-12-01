import type { useFormatter } from 'next-intl';

/**
 * Session timestamps in the interface language (next-intl's formatter) and in the user's own
 * timezone. Until UL-155 adds `tz` to the user, the timezone is the browser's — every formatter
 * below takes it explicitly so the switch is a one-line change at the call site.
 */

type Formatter = ReturnType<typeof useFormatter>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The browser's IANA zone: what the dates showed before they moved to next-intl. */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The calendar year of `date` in `timeZone`: around New Year it differs between zones. */
function yearIn(date: Date, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }).format(date);
}

/** "November 20 at 02:32 PM" (day first and 24-hour in ru); the year only when it differs from `now`'s. */
function absolute(format: Formatter, iso: string, timeZone: string | undefined, now: Date): string {
  const date = new Date(iso);
  const withYear = yearIn(date, timeZone) !== yearIn(now, timeZone);
  return format.dateTime(date, {
    day: 'numeric',
    month: 'long',
    ...(withYear ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });
}

/** When the session was opened: an absolute "when", e.g. "November 20 at 02:32 PM". */
export function formatSignedInAt(
  format: Formatter,
  iso: string,
  now: Date,
  timeZone?: string,
): string {
  return absolute(format, iso, timeZone, now);
}

/**
 * Last activity: relative while it is fresh ("5 minutes ago", "3 hours ago") and absolute from a
 * day up — the caller re-renders every minute so the text stays honest. `undefined` inside the
 * first minute: the caller says "just now" in its own words.
 */
export function formatLastActiveAt(
  format: Formatter,
  iso: string,
  now: Date,
  timeZone?: string,
): string | undefined {
  const diff = now.getTime() - new Date(iso).getTime();
  if (diff < MINUTE) return undefined;
  // Whole units, rounded down: 90 seconds is "1 minute ago", not 2.
  if (diff < HOUR) {
    const minutes = Math.floor(diff / MINUTE);
    return format.relativeTime(new Date(now.getTime() - minutes * MINUTE), { now, unit: 'minute' });
  }
  if (diff < DAY) {
    const hours = Math.floor(diff / HOUR);
    return format.relativeTime(new Date(now.getTime() - hours * HOUR), { now, unit: 'hour' });
  }
  return absolute(format, iso, timeZone, now);
}
