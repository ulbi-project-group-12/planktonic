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
    /** 1.5 MB (1,5 in the ru locale): a file size, see `fileSizeParts` */
    megabytes: { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 },
    /** 340 KB */
    kilobytes: { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 1 },
    /** 2.5 GB, see `adminSizeParts` */
    gigabytes: { style: 'unit', unit: 'gigabyte', maximumFractionDigits: 1 },
    /** 1.2 TB */
    terabytes: { style: 'unit', unit: 'terabyte', maximumFractionDigits: 1 },
  },
} satisfies Formats;

/**
 * A byte count as the arguments of `format.number`: megabytes from 1 MB up, otherwise kilobytes
 * (never below 0.1 KB). `format.number(...fileSizeParts(bytes))` renders `1.5 MB` / `340 KB`.
 */
export function fileSizeParts(bytes: number): [number, 'megabytes' | 'kilobytes'] {
  const megabytes = bytes / 1024 / 1024;
  return megabytes >= 1 ? [megabytes, 'megabytes'] : [Math.max(bytes / 1024, 0.1), 'kilobytes'];
}

const SIZE_UNITS = ['kilobytes', 'megabytes', 'gigabytes', 'terabytes'] as const;

/**
 * The arguments of `format.number` for a platform-wide byte total (UL-564). The api sends it as a
 * digit string that can pass 2^53, so the division is done in `BigInt` and only the result, with
 * one decimal, becomes a `number`. Nothing stored is `0 kB`; anything else is at least `0.1 kB`.
 */
export function adminSizeParts(bytes: string): [number, (typeof SIZE_UNITS)[number]] {
  const total = BigInt(bytes);
  if (total === 0n) return [0, 'kilobytes'];
  let unit = 1024n;
  let index = 0;
  const tenths = () => (total * 10n + unit / 2n) / unit;
  // 1023.96 MB rounds to 1024.0: that is shown as 1 GB.
  while (index < SIZE_UNITS.length - 1 && tenths() >= 10_240n) {
    unit *= 1024n;
    index += 1;
  }
  return [Math.max(Number(tenths()) / 10, 0.1), SIZE_UNITS[index] ?? 'terabytes'];
}
