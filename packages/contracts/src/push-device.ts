import { z } from 'zod';
import { HttpErrorResponse } from './errors.js';
import { AppVersionSchema, MobilePlatformSchema } from './mobile.js';

/**
 * Longest token the api stores. An APNs device token is 64 hex characters and an FCM registration
 * token is a few hundred; the bound keeps the unique index well inside a btree row.
 */
export const PUSH_TOKEN_MAX_LENGTH = 1024;

/** An APNs device token (iOS) or an FCM registration token (Android): printable, no whitespace. */
export const PushTokenSchema = z
  .string()
  .min(1)
  .max(PUSH_TOKEN_MAX_LENGTH)
  .regex(/^[\x21-\x7e]+$/, { error: 'Expected a push token without spaces' })
  .meta({ description: 'APNs device token (ios) or FCM registration token (android).' });

/**
 * `POST /api/me/push-devices` (UL-496): the app sends its token after every sign-in, on every
 * launch and whenever the push service gives it a new one. Repeating it with the same token is the
 * normal case: it only bumps `lastSeenAt`.
 */
export const RegisterPushDeviceRequestSchema = z
  .object({
    platform: MobilePlatformSchema,
    token: PushTokenSchema,
    appVersion: AppVersionSchema.meta({
      description: 'The app version sending the token, `major.minor.patch`.',
    }),
  })
  .meta({ id: 'RegisterPushDeviceRequest' });

export type RegisterPushDeviceRequest = z.infer<typeof RegisterPushDeviceRequestSchema>;

/**
 * One registered device. The token itself is never sent back: the app already has it, and the api
 * does not hand push addresses out.
 */
export const PushDeviceSchema = z
  .object({
    id: z.uuid().meta({ description: 'Device id, for `DELETE /api/me/push-devices/:id`.' }),
    platform: MobilePlatformSchema,
    appVersion: AppVersionSchema,
    registeredAt: z.iso.datetime().meta({ description: 'When this account first sent the token.' }),
    lastSeenAt: z.iso.datetime().meta({ description: 'When the token was last sent, UTC.' }),
  })
  .meta({ id: 'PushDevice' });

export type PushDevice = z.infer<typeof PushDeviceSchema>;

/** `DELETE /api/me/push-devices/:id`. */
export const PushDeviceParamsSchema = z.object({ id: z.uuid() });

export type PushDeviceParams = z.infer<typeof PushDeviceParamsSchema>;

/**
 * `404` from `DELETE /api/me/push-devices/:id` when the device does not exist, is already gone or
 * belongs to another account: one answer for all three.
 */
export const PushDeviceNotFoundResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(404),
  code: z.literal('push_device.not_found'),
});

export type PushDeviceNotFoundResponse = z.infer<typeof PushDeviceNotFoundResponseSchema>;
