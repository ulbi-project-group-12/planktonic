import type { useFormatter } from 'next-intl';

type Formatter = ReturnType<typeof useFormatter>;

/** The browser's IANA zone: what the dates showed before they moved to next-intl (until UL-155). */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The calendar year of `date` in `timeZone`: around New Year it differs between zones. */
function yearIn(date: Date, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }).format(date);
}

/**
 * When an invitation stops working, in the interface language: "November 27 at
 * 02:32 PM" (day first and 24-hour in ru); the year appears only when it differs from `now`'s.
 */
export function formatInviteExpiresAt(
  format: Formatter,
  iso: string,
  now: Date,
  timeZone?: string,
): string {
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
