import type { Formats } from 'next-intl';

/**
 * Named date, time and number formats for the whole app, rendered in the current language by
 * next-intl: `useFormatter().dateTime(date, 'date')` in a client component,
 * `(await getFormatter()).number(n, 'compact')` on the server. Typed through `AppConfig`, so an
 * unknown name fails the typecheck. Relative time: `format.relativeTime(date)`.
 */
export const formats = {
  dateTime: {
    /** 30 Nov 2026 (en); day, short month, year in ru */
    date: { day: 'numeric', month: 'short', year: 'numeric' },
    /** 30 November 2026 (en); day, full month, year in ru */
    dateLong: { day: 'numeric', month: 'long', year: 'numeric' },
    /** 2:05 PM / 14:05 */
    time: { hour: 'numeric', minute: '2-digit' },
    /** 30 Nov 2026, 2:05 PM (en); the same with a 24-hour clock in ru */
    dateTime: {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    },
  },
  number: {
    /** 1,234 / 1 234 */
    integer: { maximumFractionDigits: 0 },
    /** 1.2K (en); a decimal comma and an abbreviated word in ru */
    compact: { notation: 'compact', maximumFractionDigits: 1 },
    /** 42% / 42 % */
    percent: { style: 'percent', maximumFractionDigits: 0 },
  },
} satisfies Formats;
