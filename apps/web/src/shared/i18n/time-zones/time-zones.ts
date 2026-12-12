export interface TimeZoneOption {
  /** IANA name, sent in the PATCH. */
  value: string;
  /** What the user sees and searches: 'Europe/Berlin (UTC+1)'. */
  label: string;
}

// V8's supportedValuesOf lists geographical zones only: 'UTC' is a valid IANA id but is not
// in the catalog, so it is prepended here (the Set also guards engines that do list it).
export const TIMEZONES: string[] = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];

/**
 * The UTC offset of a zone on a given date ('GMT+3', 'GMT-5', 'GMT'). Daylight saving makes it
 * a property of the moment: Berlin is UTC+1 in winter and UTC+2 in summer.
 */
function utcOffsetLabel(timeZone: string, date: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName');

  return part?.value.replace('GMT', 'UTC') ?? 'UTC';
}

/**
 * Whether a zone moves its clocks: its offsets in January and July of `year` differ. UTC, Moscow
 * or Tokyo never do, so a standup at 02:30 there neither skips nor repeats. An unknown zone
 * counts as not moving (the form shows its own error for it).
 */
export function observesDaylightSaving(
  timeZone: string,
  year: number = new Date().getUTCFullYear(),
): boolean {
  try {
    const winter = utcOffsetLabel(timeZone, new Date(Date.UTC(year, 0, 1)));
    const summer = utcOffsetLabel(timeZone, new Date(Date.UTC(year, 6, 1)));
    return winter !== summer;
  } catch {
    return false;
  }
}

const now = new Date();

export const TIMEZONE_OPTIONS: TimeZoneOption[] = TIMEZONES.map((tz) => ({
  value: tz,
  label: `${tz} (${utcOffsetLabel(tz, now)})`,
}));

/** Fallback for the form when the profile has no tz yet (the real API before UL-155). */
export function getBrowserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
