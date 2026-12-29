import { z } from 'zod';
import { EmailInputSchema, NewPasswordSchema, PASSWORD_MIN_LENGTH } from './register.js';

/** Minutes a password reset link stays usable: the default of `access.password_reset_ttl_minutes`. */
export const PASSWORD_RESET_TTL_MINUTES = 30;

/** Base64url-encoded 32-byte reset token, without padding. */
export const PASSWORD_RESET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const PasswordResetRequestSchema = z.object({
  email: EmailInputSchema.meta({
    description: 'Email address. Leading and trailing whitespace is trimmed.',
    format: 'email',
    example: 'ada@example.com',
  }),
});

export type PasswordResetRequest = z.infer<typeof PasswordResetRequestSchema>;

export const PasswordResetRequestResponseSchema = z.object({
  expiresInMinutes: z.number().int().positive(),
});

export type PasswordResetRequestResponse = z.infer<typeof PasswordResetRequestResponseSchema>;

export const PasswordResetConfirmRequestSchema = z
  .strictObject({
    token: z.string().regex(PASSWORD_RESET_TOKEN_PATTERN).meta({
      description: 'The token from the reset link fragment.',
      writeOnly: true,
    }),
    password: NewPasswordSchema.meta({
      minLength: PASSWORD_MIN_LENGTH,
      description: 'New password for the account.',
      format: 'password',
      writeOnly: true,
      example: 'example-passphrase',
    }),
    confirmPassword: z.string().meta({
      description: 'Must exactly match password.',
      format: 'password',
      writeOnly: true,
      example: 'example-passphrase',
    }),
  })
  .refine(({ password, confirmPassword }) => password === confirmPassword, {
    path: ['confirmPassword'],
    error: 'Passwords must match',
    params: { code: 'auth.passwords_mismatch' },
  });

export type PasswordResetConfirmRequest = z.infer<typeof PasswordResetConfirmRequestSchema>;

/**
 * A named component (UL-811): without the `id`, generators name the model after whichever
 * operation with the same shape sorts first, so a new route renamed it in the native apps.
 */
export const PasswordResetConfirmResponseSchema = z
  .object({
    status: z.literal('password_reset'),
    // Optional: an api of before UL-918, during a deploy or self-hosted, sends none.
    remaining: z
      .object({
        passkeys: z.number().int().nonnegative(),
        linked: z.array(z.string()),
      })
      .optional()
      .meta({
        description:
          'Other ways into the account that the reset did not change: the number of passkeys and the providers of the linked accounts.',
      }),
  })
  .meta({ id: 'PasswordResetConfirmResponse' });

export type PasswordResetConfirmResponse = z.infer<typeof PasswordResetConfirmResponseSchema>;

export const PasswordResetRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.enum(['auth.too_many_password_reset_requests', 'auth.too_many_password_reset_attempts']),
  message: z.string(),
  retryAfterSeconds: z.number().int().positive(),
});

export type PasswordResetRateLimitResponse = z.infer<typeof PasswordResetRateLimitResponseSchema>;
