import { z } from 'zod';

/**
 * Working hours of a user (UL-352). Wall-clock times read in the user's own IANA zone
 * (`User.tz`), never a fixed offset: an offset would ignore daylight saving. Outside working hours
 * the in-app notification is still created; only external channels (Telegram, push) wait.
 *
 * No working hours (`null`) means "always allowed": a user who never opened the setting gets
 * notifications as before.
 */

/** ISO weekday: 1 is Monday, 7 is Sunday. */
export const IsoWeekday = z.int().min(1).max(7);

export type IsoWeekday = z.infer<typeof IsoWeekday>;

const WALL_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** `HH:mm` on a 24-hour clock, `00:00`–`23:59`. */
export const WallTime = z
  .string()
  .regex(WALL_TIME)
  .meta({ description: 'Wall-clock time, HH:mm on a 24-hour clock.', example: '09:00' });

/** Minutes since midnight of an `HH:mm` value. */
export function wallTimeMinutes(value: string): number {
  const [hours = 0, minutes = 0] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export const WorkHoursSchema = z
  .object({
    days: z
      .array(IsoWeekday)
      .min(1)
      .max(7)
      .meta({
        description: 'Working days, ISO weekdays: 1 is Monday, 7 is Sunday.',
        example: [1, 2, 3, 4, 5],
      }),
    start: WallTime.meta({ description: 'Start of the working day, inclusive.', example: '09:00' }),
    end: WallTime.meta({ description: 'End of the working day, exclusive.', example: '18:00' }),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.days).size !== value.days.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['days'],
        message: 'Days must not repeat',
        params: { code: 'work_hours.days_repeated' },
      });
    }
    // A night shift (22:00–06:00) is not supported yet: the end must come after the start.
    if (WALL_TIME.test(value.start) && WALL_TIME.test(value.end)) {
      if (wallTimeMinutes(value.end) <= wallTimeMinutes(value.start)) {
        ctx.addIssue({
          code: 'custom',
          path: ['end'],
          message: 'The end must be after the start',
          params: { code: 'work_hours.end_before_start' },
        });
      }
    }
  });

export type WorkHours = z.infer<typeof WorkHoursSchema>;

export const WorkHoursRequestSchema = z.object({
  workHours: WorkHoursSchema.nullable().meta({
    description: 'Working hours in the user time zone; null switches them off ("always allowed").',
  }),
});

export type WorkHoursRequest = z.infer<typeof WorkHoursRequestSchema>;

export const WorkHoursResponseSchema = z.object({
  workHours: WorkHoursSchema.nullable().meta({
    description: 'Working hours in the user time zone; null when not set ("always allowed").',
  }),
});

export type WorkHoursResponse = z.infer<typeof WorkHoursResponseSchema>;
