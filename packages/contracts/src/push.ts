import { z } from 'zod';

/**
 * Web push (UL-361): a browser subscribes with the server's VAPID public key, hands the api its
 * push endpoint and keys, and the api sends notifications through that endpoint (the browser
 * vendor's push service: Apple, Google, Mozilla). One row per browser: a user with a phone and a
 * laptop has two subscriptions, told apart by their endpoints.
 */

/** base64url without padding of exactly `length` characters, as `toJSON()` gives the keys. */
const base64Url = (length: number) =>
  z
    .string()
    .length(length)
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

/**
 * The browser vendors' push services. The api POSTs to a stored endpoint, so an arbitrary URL
 * would let a user point the server at any host (SSRF); only these hosts are accepted.
 */
export const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com', // Chrome, Edge on Android, Opera, Brave, Samsung Internet
  'updates.push.services.mozilla.com', // Firefox
  '.push.apple.com', // Safari: web.push.apple.com and its regional hosts
  '.notify.windows.com', // Edge on Windows
] as const;

/** Whether `url` is an https URL of a known push service (see `PUSH_SERVICE_HOSTS`). */
export function isPushServiceUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.some((allowed) =>
    allowed.startsWith('.') ? host.endsWith(allowed) : host === allowed,
  );
}

const PushEndpointSchema = z
  .url({ protocol: /^https$/ })
  .max(PUSH_ENDPOINT_MAX_LENGTH)
  .refine(isPushServiceUrl, { error: 'Expected the URL of a browser push service' })
  .meta({ description: 'The push service URL from `PushSubscription.endpoint`.' });

/** `PUT /api/push/subscriptions`: `PushSubscription.toJSON()` without `expirationTime`. */
export const PushSubscriptionRequestSchema = z
  .object({
    endpoint: PushEndpointSchema,
    keys: z.object({
      /** The browser's P-256 public key (65 bytes, 87 characters in base64url). */
      p256dh: base64Url(87),
      /** The 16-byte authentication secret (22 characters in base64url). */
      auth: base64Url(22),
    }),
  })
  .meta({ id: 'PushSubscriptionRequest' });

export type PushSubscriptionRequest = z.infer<typeof PushSubscriptionRequestSchema>;

/** `POST /api/push/unsubscribe`: forget this browser's subscription. Any https URL: it only deletes. */
export const PushUnsubscribeRequestSchema = z
  .object({
    endpoint: z
      .url({ protocol: /^https$/ })
      .max(PUSH_ENDPOINT_MAX_LENGTH)
      .meta({ description: 'The push service URL from `PushSubscription.endpoint`.' }),
  })
  .meta({ id: 'PushUnsubscribeRequest' });

export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;

/** `POST /api/push/test`: how many of the user's browsers the test notification went to. */
export const PushTestResponseSchema = z
  .object({
    /** Subscriptions the push service accepted the notification for. */
    sent: z.int().nonnegative(),
    /** Subscriptions the push service reported as gone (404/410) and this request deleted. */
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
