import { z } from 'zod';

/**
 * Response body of POST /api/auth/logout.
 * The server revokes the session of the refresh token: the httpOnly cookie on the web, which it
 * also clears, or the `refreshToken` body field of a native app (UL-492, `RefreshRequestSchema`).
 */
export const LogoutResponseSchema = z.looseObject({});

export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;
