import { z } from 'zod';

/**
 * Email confirmation at registration (UL-158). The letter carries a link with a random token.
 * The token works once, for `EMAIL_VERIFICATION_TTL_HOURS`, and a resend replaces the previous
 * letter's token. Unlike the sign-in link (UL-458) the token only marks the address confirmed —
 * it opens no session — so it lives longer.
 */
export const EMAIL_VERIFICATION_TTL_HOURS = 24;

/** The link token: 32 random bytes as unpadded base64url. */
export const EMAIL_VERIFICATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Shortest pause between two resends of one account, in seconds. */
export const EMAIL_VERIFICATION_RESEND_AFTER_SECONDS = 60;

export const EmailVerificationConfirmRequestSchema = z.strictObject({
  token: z.string().regex(EMAIL_VERIFICATION_TOKEN_PATTERN).meta({
    description: 'The token from the link in the letter (the part after `#`).',
    writeOnly: true,
  }),
});

export type EmailVerificationConfirmRequest = z.infer<typeof EmailVerificationConfirmRequestSchema>;

/**
 * `200` when the link confirmed the address. A used link is a `409`, an expired or unknown one a
 * `410`; the client shows its own screen for each. A named component, so that the model of the
 * native apps keeps its name when another route answers with the same shape (UL-811).
 */
export const EmailVerificationConfirmResponseSchema = z
  .object({
    status: z.literal('confirmed'),
  })
  .meta({ id: 'EmailVerificationConfirmResponse' });

export type EmailVerificationConfirmResponse = z.infer<
  typeof EmailVerificationConfirmResponseSchema
>;

/**
 * `202`: the letter is accepted for sending. The address is the account's own — the route needs a
 * session — so the answer tells nothing a stranger could use.
 */
export const EmailVerificationResendResponseSchema = z.object({
  resendAfterSeconds: z.int().positive().meta({
    description: 'Pause before the account may resend again.',
    example: EMAIL_VERIFICATION_RESEND_AFTER_SECONDS,
  }),
});

export type EmailVerificationResendResponse = z.infer<typeof EmailVerificationResendResponseSchema>;

/** `429` of the resend route: too many letters for the account or the client. */
export const EmailVerificationRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.literal('auth.too_many_email_verification_requests'),
  message: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type EmailVerificationRateLimitResponse = z.infer<
  typeof EmailVerificationRateLimitResponseSchema
>;
