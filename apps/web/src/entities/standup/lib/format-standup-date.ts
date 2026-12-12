/**
 * A standup day (`YYYY-MM-DD`, already counted in the standup's time zone) as a readable date.
 * Formatted in UTC on purpose: the date is a calendar day, not an instant, so the reader's own
 * zone must not move it to the day before.
 */
export function formatStandupDate(localDate: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${localDate}T00:00:00.000Z`));
}
