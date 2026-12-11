import { z } from 'zod';

/**
 * Per-user rate limits (UL-417, STACK §4.7). One refusal shape for every path, so a client
 * handles it once: the REST answer is `429` with this body and a `Retry-After` header in whole
 * seconds; a socket event that carries an ack gets `{ error: <the same body> }` in that ack. An
 * event without an ack (`typing`) over its limit is dropped silently.
 *
 * `retryAfterMs` is how long until the next try can pass; the client shows "retry in N s"
 * ({@link retryAfterSeconds}) and keeps the message in its retryable failed state. A refused
 * send stores nothing, so a retry with the same `clientMsgId` creates the message once.
 */
export const RATE_LIMITED_CODE = 'request.rate_limited';

export const RateLimitedResponse = z
  .object({
    statusCode: z.literal(429),
    code: z.literal(RATE_LIMITED_CODE),
    message: z.string(),
    error: z.string(),
    retryAfterMs: z.int().positive(),
  })
  .meta({
    id: 'RateLimitedResponse',
    description: 'A per-user rate limit refused the request; retry after `retryAfterMs`.',
  });

export type RateLimitedResponse = z.infer<typeof RateLimitedResponse>;

/** The ack of a socket event refused by its rate limit. */
export const RateLimitedAck = z.object({ error: RateLimitedResponse });

export type RateLimitedAck = z.infer<typeof RateLimitedAck>;

/** Whole seconds to show ("retry in N s"), the same rounding as the `Retry-After` header. */
export function retryAfterSeconds(retryAfterMs: number): number {
  return Math.max(1, Math.ceil(retryAfterMs / 1000));
}
