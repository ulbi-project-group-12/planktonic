import { z } from 'zod';

/**
 * "Do not disturb" for a period (UL-351). The api stores only the moment it ends
 * (`User.dndUntil`): the mode expires by itself, no job has to switch it off. While it lasts the
 * external channels (Telegram, push) wait; the in-app notification center fills as usual.
 */

/**
 * How the period is chosen:
 * - `hour`: one hour from now;
 * - `morning`: until the next 09:00 in the user's own time zone (`DND_MORNING_HOUR`);
 * - `until`: until the moment given in `until`.
 */
export const DND_PRESETS = ['hour', 'morning', 'until'] as const;

export const DndPreset = z.enum(DND_PRESETS);

export type DndPreset = z.infer<typeof DndPreset>;

/** "Until morning" ends at this hour (0–23) of the user's zone: the nearest one after now. */
export const DND_MORNING_HOUR = 9;

/** The longest period "do not disturb" can be set for, in milliseconds: 7 days. */
export const DND_MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/** `until` as the contract takes it: ISO 8601 with an offset, never a zone-less local time. */
const DndUntil = z.iso.datetime({ offset: true });

export const SetDndRequestSchema = z
  .object({
    preset: DndPreset.meta({
      description:
        '`hour`: one hour from now. `morning`: until the next 09:00 in the user time zone. ' +
        '`until`: until the moment in `until`.',
      example: 'morning',
    }),
    until: DndUntil.meta({
      description:
        'End of the period, ISO 8601 with an offset. Required with `preset: until`, ' +
        'otherwise not allowed. Must be in the future and at most 7 days ahead.',
      example: '2026-12-11T09:00:00.000Z',
    }).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.preset !== 'until') {
      if (body.until !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['until'],
          message: 'Only allowed with preset "until"',
          params: { code: 'dnd.until_not_allowed' },
        });
      }
      return;
    }
    if (body.until === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['until'],
        message: 'Required',
        params: { code: 'validation.required' },
      });
      return;
    }
    // A malformed value already has its format issue; `Date.parse` would read a zone-less time in
    // the parser's own zone and add a second, machine-dependent one.
    if (!DndUntil.safeParse(body.until).success) return;
    // The bound is checked against the clock of whoever parses: the api re-parses every request,
    // so its own clock decides.
    const until = Date.parse(body.until);
    const now = Date.now();
    if (until <= now) {
      ctx.addIssue({
        code: 'custom',
        path: ['until'],
        message: 'Must be in the future',
        params: { code: 'dnd.until_in_past' },
      });
    } else if (until - now > DND_MAX_DURATION_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['until'],
        message: 'Must be at most 7 days ahead',
        params: { code: 'dnd.until_too_far' },
      });
    }
  });

export type SetDndRequest = z.infer<typeof SetDndRequestSchema>;

export const DndStatusResponseSchema = z.object({
  until: z.iso
    .datetime()
    .nullable()
    .meta({
      description:
        'When "do not disturb" ends (UTC, ISO 8601); null when it is off. A moment in the past ' +
        'is never returned: an expired period reads as null.',
      example: '2026-12-11T06:00:00.000Z',
    }),
});

export type DndStatusResponse = z.infer<typeof DndStatusResponseSchema>;
