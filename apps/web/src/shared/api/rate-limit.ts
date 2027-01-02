import { RateLimitedResponse } from '@app/contracts';
import { isApiError } from './errors';

/** What a `429` that names no wait is given, a proxy's for one: the UI still waits. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 5_000;

/** Any `429` code may name its wait (the AI quota does too), so only the field is read. */
const NamedWait = RateLimitedResponse.pick({ retryAfterMs: true });

/**
 * How long a `429` asks to wait: what its body says, else its `Retry-After`, else the default.
 * `null` for any other failure.
 */
export function rateLimitWaitMs(error: unknown): number | null {
  if (!isApiError(error) || error.status !== 429) return null;
  const body = NamedWait.safeParse(error.body);
  if (body.success) return body.data.retryAfterMs;
  const { retryAfterMs } = error;
  return retryAfterMs !== undefined && retryAfterMs > 0 ? retryAfterMs : DEFAULT_RATE_LIMIT_WAIT_MS;
}
