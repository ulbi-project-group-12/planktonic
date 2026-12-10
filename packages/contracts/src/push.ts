import { z } from 'zod';

/**
 * Web push (UL-361): a browser subscribes with the server's VAPID public key, hands the api its
 * push endpoint and keys, and the api sends notifications through that endpoint (the browser
 * vendor's push service: Apple, Google, Mozilla). One row per browser: a user with a phone and a
 * laptop has two subscriptions, told apart by their endpoints.
 */

/** base64url without padding, as `PushSubscription.toJSON()` gives the keys. */
const base64Url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/, { error: 'Expected base64url without padding' });

/** `GET /api/push/config`: the VAPID public key, `null` while web push is not configured. */
export const PushConfigResponseSchema = z
  .object({
    publicKey: z.string().nullable(),
  })
  .meta({ id: 'PushConfigResponse' });

export type PushConfigResponse = z.infer<typeof PushConfigResponseSchema>;

/** The longest push endpoint the api stores; real ones are a few hundred characters. */
export const PUSH_ENDPOINT_MAX_LENGTH = 2048;

const PushEndpointSchema = z
  .url({ protocol: /^https$/ })
  .max(PUSH_ENDPOINT_MAX_LENGTH)
  .meta({ description: 'The push service URL from `PushSubscription.endpoint`.' });

/** `PUT /api/push/subscriptions`: `PushSubscription.toJSON()` without `expirationTime`. */
export const PushSubscriptionRequestSchema = z
  .object({
    endpoint: PushEndpointSchema,
    keys: z.object({
      /** The browser's P-256 public key (65 bytes, 87 characters in base64url). */
      p256dh: base64Url(128),
      /** The 16-byte authentication secret (22 characters in base64url). */
      auth: base64Url(64),
    }),
  })
  .meta({ id: 'PushSubscriptionRequest' });

export type PushSubscriptionRequest = z.infer<typeof PushSubscriptionRequestSchema>;

/** `POST /api/push/unsubscribe`: forget this browser's subscription. */
export const PushUnsubscribeRequestSchema = z
  .object({ endpoint: PushEndpointSchema })
  .meta({ id: 'PushUnsubscribeRequest' });

export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;

/** `POST /api/push/test`: how many of the user's browsers the test notification went to. */
export const PushTestResponseSchema = z
  .object({
    /** Subscriptions the push service accepted the notification for. */
    sent: z.int().nonnegative(),
    /** Subscriptions the push service reported as gone (404/410); the api deleted them. */
    removed: z.int().nonnegative(),
  })
  .meta({ id: 'PushTestResponse' });

export type PushTestResponse = z.infer<typeof PushTestResponseSchema>;

/** The longest notification text the api puts in a push payload. */
export const PUSH_TEXT_MAX_LENGTH = 200;

/**
 * The JSON payload of every push the api sends, read by the service worker (apps/web/public/sw.js).
 * It stays far below Apple's 4 KB limit. `url` is a same-origin path the notification opens.
 */
export const PushPayloadSchema = z
  .object({
    title: z.string().min(1).max(PUSH_TEXT_MAX_LENGTH),
    body: z.string().max(PUSH_TEXT_MAX_LENGTH),
    // A path of this app: `/x`, never `//host/x` or `/\\host`, which browsers resolve elsewhere.
    url: z.string().regex(/^\/(?![/\\])/, { error: 'Expected a path of this app' }),
    /** Notifications with one tag replace each other instead of piling up. */
    tag: z.string().max(64).optional(),
  })
  .meta({ id: 'PushPayload' });

export type PushPayload = z.infer<typeof PushPayloadSchema>;
