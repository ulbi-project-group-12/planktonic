import { TZDate } from '@date-fns/tz';
import { DND_MORNING_HOUR, type DndPreset } from '@app/contracts';

/**
 * Quiet time of a user (UL-351): pure functions of the stored settings and `now`, so callers and
 * tests pass the clock in. UL-352 adds working hours (`nextAllowedAt`) next to these; UL-358 and
 * UL-362 ask them before an external delivery (Telegram, push). The in-app notification is never
 * held back: see `planDelivery`.
 */

/** The part of a user quiet time reads. */
export interface QuietTimeUser {
  /** When "do not disturb" ends; null when it is off. */
  dndUntil: Date | null;
}

/** Whether "do not disturb" is on at `now`: until the stored moment, not at it. */
export function isQuiet(user: QuietTimeUser, now: Date): boolean {
  return user.dndUntil !== null && now.getTime() < user.dndUntil.getTime();
}

/** The stored end as the api reports it: an end that has passed reads as off. */
export function activeDndUntil(user: QuietTimeUser, now: Date): Date | null {
  return isQuiet(user, now) ? user.dndUntil : null;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * The moment a preset ends, in UTC.
 * - `hour`: one hour from `now`.
 * - `morning`: the nearest `DND_MORNING_HOUR`:00 (09:00) in the zone `tz` strictly after `now`.
 *   At 23:00 that is tomorrow 09:00, at 02:00 today 09:00, at 09:00 sharp tomorrow 09:00. The
 *   wall time is built in the zone, so a daylight-saving change in between is accounted for.
 */
export function presetEndsAt(preset: Exclude<DndPreset, 'until'>, tz: string, now: Date): Date {
  if (preset === 'hour') return new Date(now.getTime() + HOUR_MS);

  const local = new TZDate(now.getTime(), tz);
  const morning = new TZDate(
    local.getFullYear(),
    local.getMonth(),
    local.getDate(),
    DND_MORNING_HOUR,
    0,
    0,
    0,
    tz,
  );
  if (morning.getTime() <= now.getTime()) morning.setDate(morning.getDate() + 1);
  return new Date(morning.getTime());
}

/** Where a notification goes at `now`: the center always, external channels only outside quiet time. */
export interface DeliveryPlan {
  /** The in-app notification center: always created, quiet time or not. */
  inApp: true;
  /** External channels (Telegram, push): now, or held until quiet time is over. */
  external: 'now' | 'deferred';
}

/**
 * The rule UL-358 and UL-362 build on: quiet time only defers the external channels, it never
 * drops or delays the in-app notification.
 */
export function planDelivery(user: QuietTimeUser, now: Date): DeliveryPlan {
  return { inApp: true, external: isQuiet(user, now) ? 'deferred' : 'now' };
}
