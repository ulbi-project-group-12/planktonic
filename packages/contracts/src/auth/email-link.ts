import { z } from 'zod';
import { RefreshTokenSchema } from './refresh.js';
import { LoginRequestSchema } from './login.js';

/**
 * Passwordless sign-in by an emailed link or code (UL-458). One letter carries both: a link with a
 * random token and a 6-digit code. Each works once, for `EMAIL_LINK_TTL_MINUTES`, and a new
 * request replaces the previous letter's link and code.
 */
export const EMAIL_LINK_TTL_MINUTES = 15;

/** The 6-digit code of the letter, digits only (leading zeros count). */
export const EMAIL_LINK_CODE_PATTERN = /^\d{6}$/;

/** The link token: 32 random bytes as unpadded base64url. */
export const EMAIL_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const email = LoginRequestSchema.shape.email;

/**
 * An address of the web app (`/invite/abc`) to return to after signing in by the letter. Only
 * paths of this site. The api keeps it with the link (never in the emailed URL: it may hold an
 * invite token) and returns it only once sign-in completes; the web app checks it again before
 * following it.
 */
export const EMAIL_LINK_NEXT_PATTERN = /^\/(?![/\\])[^\s]*$/;

export const EmailLinkRequestSchema = z.object({
  email,
  next: z.string().max(2048).regex(EMAIL_LINK_NEXT_PATTERN).optional().meta({
    description:
      'In-app path to open after signing in by the link or the code, e.g. `/invite/abc`. Stored with the link, returned by verify.',
    example: '/invite/abc',
  }),
});

export type EmailLinkRequest = z.infer<typeof EmailLinkRequestSchema>;

/**
 * `202` to every well-formed request, whether or not the address belongs to an account: the
 * answer must not tell who is registered.
 */
export const EmailLinkRequestResponseSchema = z.object({
  expiresInMinutes: z.int().positive().meta({
    description: 'How long the link and the code in the letter stay valid.',
    example: EMAIL_LINK_TTL_MINUTES,
  }),
});

export type EmailLinkRequestResponse = z.infer<typeof EmailLinkRequestResponseSchema>;

export const EmailLinkTokenVerifySchema = z.strictObject({
  token: z.string().regex(EMAIL_LINK_TOKEN_PATTERN).meta({
    description: 'The token from the link in the letter (the part after `#`).',
    writeOnly: true,
  }),
});

export const EmailLinkCodeVerifySchema = z.strictObject({
  email,
  code: z.string().trim().regex(EMAIL_LINK_CODE_PATTERN).meta({
    description: 'The 6-digit code from the letter.',
    example: '042917',
    writeOnly: true,
  }),
});

/** Either the link's token or the address with the letter's code. */
export const EmailLinkVerifyRequestSchema = z.union([
  EmailLinkTokenVerifySchema,
  EmailLinkCodeVerifySchema,
]);

export type EmailLinkVerifyRequest = z.infer<typeof EmailLinkVerifyRequestSchema>;

/** The session of a password login, plus the return address stored with the link. */
export const EmailLinkVerifyResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: RefreshTokenSchema.optional(),
  next: z.string().optional().meta({
    description: 'The in-app path the sign-in was requested from, if any (`/invite/abc`).',
  }),
});

export type EmailLinkVerifyResponse = z.infer<typeof EmailLinkVerifyResponseSchema>;

/** `429` of either route: too many letters for an address or a client, or too many tries. */
export const EmailLinkRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.enum(['auth.too_many_email_link_requests', 'auth.too_many_email_link_attempts']),
  message: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type EmailLinkRateLimitResponse = z.infer<typeof EmailLinkRateLimitResponseSchema>;
