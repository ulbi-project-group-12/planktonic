import { LOCALE_COOKIE_MAX_AGE } from './config';
import { writeCookie } from './profile-locale';
import { getBrowserTimeZone } from './time-zones';

/**
 * The zone of the device the person reads on (UL-871), written by the browser so the server can
 * render times in it. Not the profile's `tz`: that one is for schedules (work hours, "do not
 * disturb", standups) and stays put while the person travels. Not a secret.
 */
export const TIME_ZONE_COOKIE = 'time_zone';

/** The zone of a request without a usable cookie: the same on every server, whatever its `TZ`. */
export const FALLBACK_TIME_ZONE = 'UTC';

/** Longer than any IANA name; a longer value is not worth handing to `Intl`. */
const MAX_LENGTH = 64;

/** A zone this runtime can format in, or undefined. The value may come from anyone (a cookie). */
export function parseTimeZone(value: string | null | undefined): string | undefined {
  if (!value || value.length > MAX_LENGTH) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

/**
 * Saves the browser's zone for the next request. Written blindly: the old value may be broken.
 * A browser that refuses cookies by throwing loses only this hint, not the page.
 */
export function rememberBrowserTimeZone(): void {
  const timeZone = parseTimeZone(getBrowserTimeZone());
  if (!timeZone) return;
  try {
    writeCookie(TIME_ZONE_COOKIE, timeZone, LOCALE_COOKIE_MAX_AGE);
  } catch {
    // The time on screen is right without the cookie: `ViewerTimeZone` uses the browser's zone.
  }
}
