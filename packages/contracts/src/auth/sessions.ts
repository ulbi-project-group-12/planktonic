import { z } from 'zod';
import { HttpErrorResponse } from '../errors.js';

/**
 * One signed-in device of the account, as the "Devices" settings screen shows it.
 *
 * Deliberately absent: the refresh-token hash, the raw `User-Agent` and the IP address.
 */
export const AuthSessionSchema = z.object({
  id: z.uuid().meta({ description: 'Session id: the `sid` claim of its access tokens.' }),
  browser: z.string().nullable().meta({
    description: 'Browser name and major version parsed from `User-Agent`; null when unknown.',
    example: 'Chrome 130',
  }),
  os: z.string().nullable().meta({
    description: 'Operating system parsed from `User-Agent`; null when unknown.',
    example: 'Windows 11',
  }),
  signedInAt: z.iso.datetime().meta({ description: 'When the sign-in created the session, UTC.' }),
  lastActiveAt: z.iso
    .datetime()
    .meta({ description: 'When the session last refreshed its token, UTC.' }),
  isCurrent: z.boolean().meta({
    description:
      'The session of the access token that made this request. It ends through sign-out only.',
  }),
});

export type AuthSession = z.infer<typeof AuthSessionSchema>;

/** `GET /api/auth/sessions`: the active sessions of the caller, most recently active first. */
export const AuthSessionsResponseSchema = z.array(AuthSessionSchema);

export type AuthSessionsResponse = z.infer<typeof AuthSessionsResponseSchema>;

/** `DELETE /api/auth/sessions/:sessionId`. */
export const AuthSessionParamsSchema = z.object({ sessionId: z.uuid() });

export type AuthSessionParams = z.infer<typeof AuthSessionParamsSchema>;

/** Response body of `DELETE /api/auth/sessions/:sessionId` when the session is revoked. */
export const RevokeAuthSessionResponseSchema = z.looseObject({});

export type RevokeAuthSessionResponse = z.infer<typeof RevokeAuthSessionResponseSchema>;

/** Response body of `DELETE /api/auth/sessions` (revokes every session except the current one). */
export const RevokeOtherAuthSessionsResponseSchema = z.object({
  revokedCount: z.number().int().nonnegative().meta({
    description: 'Number of other active sessions that were revoked.',
  }),
});

export type RevokeOtherAuthSessionsResponse = z.infer<typeof RevokeOtherAuthSessionsResponseSchema>;

/**
 * `404` from `DELETE /api/auth/sessions/:sessionId` when the session does not exist, has already
 * ended or belongs to another account: the same answer for all three, so a stranger learns nothing.
 */
export const AuthSessionNotFoundResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(404),
  code: z.literal('auth.session_not_found'),
});

export type AuthSessionNotFoundResponse = z.infer<typeof AuthSessionNotFoundResponseSchema>;
