import { z } from 'zod';
import { EMAIL_LINK_CODE_PATTERN } from './email-link.js';
import { PASSWORD_MAX_LENGTH } from './register.js';

/**
 * Re-authentication of the current session (UL-484): a short window in which sensitive account
 * changes (today: enabling 2FA) are allowed. It does not slide: a later re-authentication starts
 * a fresh window, using the window does not extend it.
 */
export const REAUTH_WINDOW_MINUTES = 10;

/** How long an emailed re-authentication code lives. */
export const REAUTH_CODE_TTL_MINUTES = 10;

/** How the current account proves its owner: its password, or a code mailed to its address. */
export const ReauthMethodSchema = z.enum(['password', 'email_code']).meta({
  id: 'ReauthMethod',
  description:
    '`password` for an account with a password; `email_code` for a passwordless account ' +
    '(email link, GitHub, Google, Apple), which gets a 6-digit code at its profile address.',
});

export type ReauthMethod = z.infer<typeof ReauthMethodSchema>;

export const ReauthStatusResponseSchema = z.object({
  method: ReauthMethodSchema,
  /** End of the current session's window; null when the session has not re-authenticated. */
  expiresAt: z.iso.datetime().nullable(),
});

export type ReauthStatusResponse = z.infer<typeof ReauthStatusResponseSchema>;

/**
 * Exactly one of `password` (accounts with a password) or `code` (passwordless accounts). A null
 * field counts as absent: generated clients that encode defaults (Kotlin) send `"code": null`.
 */
export const ReauthRequestSchema = z
  .object({
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH).nullish(),
    code: z.string().trim().regex(EMAIL_LINK_CODE_PATTERN).nullish(),
  })
  .refine((body) => (body.password == null) !== (body.code == null), {
    message: 'Send either password or code',
  });

export type ReauthRequest = z.infer<typeof ReauthRequestSchema>;

export const ReauthResponseSchema = z.object({
  method: ReauthMethodSchema,
  /** End of the fresh window: now + REAUTH_WINDOW_MINUTES. */
  expiresAt: z.iso.datetime(),
});

export type ReauthResponse = z.infer<typeof ReauthResponseSchema>;

export const ReauthCodeResponseSchema = z.object({
  /** When the mailed code stops working. */
  expiresAt: z.iso.datetime(),
  /** How long until another code may be requested. */
  resendAfterSeconds: z.int().positive(),
});

export type ReauthCodeResponse = z.infer<typeof ReauthCodeResponseSchema>;

/** 429 of the re-authentication routes; `Retry-After` carries the same wait. */
export const ReauthRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.enum(['auth.too_many_reauth_attempts', 'auth.too_many_reauth_codes']),
  message: z.string(),
  error: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type ReauthRateLimitResponse = z.infer<typeof ReauthRateLimitResponseSchema>;
