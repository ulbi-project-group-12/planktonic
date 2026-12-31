import { z } from 'zod';

/** What a platform admin does to an account (UL-565): ban, unban, sign out everywhere. */

export const ADMIN_USER_REASON_MIN_LENGTH = 3;
export const ADMIN_USER_REASON_MAX_LENGTH = 500;

/**
 * Body of `POST /api/admin/users/:userId/ban`, `/unban` and `/sign-out`. The reason goes to the
 * audit journal; the user reads the one of a ban in their letter.
 */
export const AdminUserActionRequestSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(ADMIN_USER_REASON_MIN_LENGTH)
    .max(ADMIN_USER_REASON_MAX_LENGTH)
    .refine((value) => !value.includes('\u0000'), {
      error: 'Reason must not contain a null character',
      params: { code: 'validation.null_character' },
    })
    .meta({ description: 'Why; required. The user reads the reason of a ban in their letter.' }),
});

export type AdminUserActionRequest = z.infer<typeof AdminUserActionRequestSchema>;

/** `POST /api/admin/users/:userId/sign-out`. */
export const AdminSignOutUserResponseSchema = z.object({
  revokedCount: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'How many live sessions this call ended.' }),
});

export type AdminSignOutUserResponse = z.infer<typeof AdminSignOutUserResponseSchema>;
