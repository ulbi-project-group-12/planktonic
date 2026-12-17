import type { PushPlatform } from '../../generated/prisma/client.js';

/** What a phone shows, plus the ids the app opens when the notification is tapped. */
export interface PushPayload {
  title: string;
  body: string;
  /** Grouping key: notifications of one channel stack together. */
  threadId: string;
  /** String values only: FCM `data` accepts nothing else, APNs gets them as top-level keys. */
  data: Record<string, string>;
}

/**
 * The result of one send:
 * - `sent`: the push service accepted it;
 * - `dead`: the service said this token will never work again, so the row is deleted;
 * - `failed`: anything else (a timeout, a 5xx, a rejected credential). The token is kept.
 */
export type PushOutcome = 'sent' | 'dead' | 'failed';

/** One push service: APNs for iOS, FCM for Android. */
export interface PushProvider {
  readonly platform: PushPlatform;
  send(token: string, payload: PushPayload): Promise<PushOutcome>;
  close(): Promise<void>;
}

/** The longest body sent: a whole message would only be cut by the phone, and FCM caps at 4 KB. */
export const PUSH_BODY_MAX_LENGTH = 200;

/** `text` cut to `max` characters (whole code points), with an ellipsis when it was longer. */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}
