import { RATE_LIMITED_CODE } from '@app/contracts';
import { getApiErrorCode, rateLimitWaitMs } from '@/shared/api';
import { type RateLimitWait, startRateLimitWait } from '@/shared/lib';

/** How long a `429` asks to wait; `0` for any other failure. */
export function retryAfterMs(error: unknown): number {
  return rateLimitWaitMs(error) ?? 0;
}

/** When the per-user limit lets the next question through; the day limits have their own texts. */
export function rateLimitWait(error: unknown): RateLimitWait | null {
  const wait = retryAfterMs(error);
  if (wait === 0 || getApiErrorCode(error)?.code !== RATE_LIMITED_CODE) return null;
  return startRateLimitWait(wait);
}
