import { z } from 'zod';

/** Longest refresh token the api accepts in a body; its own tokens are about 300 characters. */
export const REFRESH_TOKEN_MAX_LENGTH = 4096;

/**
 * The refresh token of a native app (UL-492): in the response body of every sign-in and of
 * `/auth/refresh`, only for a request with `X-Client: ios|android`. The web never gets it here,
 * its token stays in the httpOnly cookie. Each refresh replaces it: keep only the newest one.
 */
export const RefreshTokenSchema = z.string().min(1).max(REFRESH_TOKEN_MAX_LENGTH).meta({
  description:
    'Native apps only (`X-Client: ios|android`): the new refresh token. The web gets it as the httpOnly cookie instead. Each refresh replaces it.',
});

/**
 * Body of POST /api/auth/refresh and /api/auth/logout from a native app (UL-492). The web sends
 * no body: its token is the cookie, and a body token from the web is ignored.
 */
export const RefreshRequestSchema = z
  .object({ refreshToken: z.string().min(1).max(REFRESH_TOKEN_MAX_LENGTH) })
  .partial();

export type RefreshRequest = z.infer<typeof RefreshRequestSchema>;

/**
 * Response body of POST /api/auth/refresh: a new short-lived access token, and for a native app
 * the rotated refresh token. The web's refresh token travels only in the httpOnly cookie.
 */
export const RefreshResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: RefreshTokenSchema.optional(),
});

export type RefreshResponse = z.infer<typeof RefreshResponseSchema>;

/** 401 returned for missing, malformed, expired or revoked refresh credentials. */
export const RefreshUnauthorizedResponseSchema = z.object({
  statusCode: z.literal(401),
  code: z.literal('auth.unauthorized'),
  message: z.literal('Unauthorized'),
  error: z.literal('Unauthorized'),
});

/** 503 returned when the server has no refresh signing secret configured. */
export const RefreshUnavailableResponseSchema = z.object({
  statusCode: z.literal(503),
  code: z.literal('service.unavailable'),
  message: z.literal('Refresh is unavailable'),
  error: z.literal('Service Unavailable'),
});
