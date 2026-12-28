// GitHub webhook signatures (UL-317, architecture §8 "Webhook"): `X-Hub-Signature-256` is
// `sha256=` and the hex HMAC-SHA256 of the request body, keyed with the App's webhook secret.
// The HMAC is taken over the raw bytes exactly as they arrived: parsing and re-serializing the
// JSON would change whitespace, key order or escapes and break the signature. The legacy SHA-1
// `X-Hub-Signature` is never accepted.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = /^sha256=([0-9a-f]{64})$/i;

/**
 * Whether `header` is the signature of `rawBody` under `secret`. The comparison runs in constant
 * time over two 32-byte digests: the header's shape is checked first, so `timingSafeEqual` never
 * sees buffers of different lengths (it would throw) and the time spent does not depend on how
 * many leading bytes match.
 */
export function isValidWebhookSignature(
  secret: string,
  rawBody: Buffer | undefined,
  header: string | undefined,
): boolean {
  if (!rawBody || typeof header !== 'string') return false;
  const match = SIGNATURE_HEADER.exec(header.trim());
  const received = match?.[1];
  if (!received) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(received, 'hex'));
}
