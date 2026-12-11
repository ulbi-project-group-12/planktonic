import { TZDate } from '@date-fns/tz';
import { DND_MORNING_HOUR, type DndPreset, type WorkHours, wallTimeMinutes } from '@app/contracts';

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

/** What the external-delivery rules read: "do not disturb", the zone and the working hours. */
export interface DeliveryUser extends QuietTimeUser {
  /** IANA zone of the working hours (`User.tz`). */
  tz: string;
  /** Working hours in `tz`; null means "always allowed". */
  workHours: WorkHours | null;
}

/** ISO weekday (1 Monday … 7 Sunday) of a zoned date. */
const isoWeekday = (date: TZDate) => (date.getDay() === 0 ? 7 : date.getDay());

/**
 * The first moment at or after `now` an external channel may deliver (UL-352).
 *
 * - "Do not disturb" first: while it lasts, the search starts from its end.
 * - No working hours: that moment as it is ("always allowed").
 * - Otherwise: the moment itself when it falls on a working day with `start <= time < end` in
 *   `tz`, else the start of the next working interval. Wall times are built in the zone, so a
 *   daylight-saving change is followed; a start that does not exist that day (02:30 on a
 *   spring-forward night) is moved forward by `TZDate`.
 */
export function nextAllowedAt(user: DeliveryUser, now: Date): Date {
  const from = isQuiet(user, now) && user.dndUntil ? user.dndUntil : now;
  const hours = user.workHours;
  if (!hours) return from;

  const startMinutes = wallTimeMinutes(hours.start);
  const endMinutes = wallTimeMinutes(hours.end);
  const local = new TZDate(from.getTime(), user.tz);
  const at = (dayOffset: number, minutes: number) =>
    new TZDate(
      local.getFullYear(),
      local.getMonth(),
      local.getDate() + dayOffset,
      Math.floor(minutes / 60),
      minutes % 60,
      0,
      0,
      user.tz,
    );

  // Today and the next seven days always contain a working day: `days` is never empty.
  for (let offset = 0; offset <= 7; offset += 1) {
    const start = at(offset, startMinutes);
    if (!hours.days.includes(isoWeekday(start))) continue;
    if (from.getTime() < start.getTime()) return new Date(start.getTime());
    if (from.getTime() < at(offset, endMinutes).getTime()) return from;
  }
  return from;
}

/** Where a notification goes at `now`: the center always, external channels only outside quiet time. */
export interface DeliveryPlan {
  /** The in-app notification center: always created, quiet time or not. */
  inApp: true;
  /** External channels (Telegram, push): now, or held until quiet time is over. */
  external: 'now' | 'deferred';
  /** When the external channels may send: `now`, or the end of quiet time. */
  sendAt: Date;
}

/**
 * The rule UL-358 and UL-362 build on: quiet time ("do not disturb", outside working hours) only
 * defers the external channels, it never drops or delays the in-app notification. Without `tz`
 * and `workHours` only "do not disturb" counts.
 */
export function planDelivery(
  user: QuietTimeUser & Partial<Omit<DeliveryUser, 'dndUntil'>>,
  now: Date,
): DeliveryPlan {
  const sendAt = nextAllowedAt(
    { dndUntil: user.dndUntil, tz: user.tz ?? 'UTC', workHours: user.workHours ?? null },
    now,
  );
  return {
    inApp: true,
    external: sendAt.getTime() > now.getTime() ? 'deferred' : 'now',
    sendAt,
  };
}
