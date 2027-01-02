import { describe, expect, it } from 'vitest';
import { ApiError } from './http-client';
import { DEFAULT_RATE_LIMIT_WAIT_MS, rateLimitWaitMs } from './rate-limit';

describe('rateLimitWaitMs (UL-419)', () => {
  const body = {
    statusCode: 429,
    code: 'request.rate_limited',
    message: 'Slow down',
    error: 'Too Many Requests',
    retryAfterMs: 3_000,
  };

  it('takes the wait from the body of a 429, before the header', () => {
    expect(rateLimitWaitMs(new ApiError(429, body, 9_000))).toBe(3_000);
  });

  it('takes the Retry-After header when the body names no wait', () => {
    expect(rateLimitWaitMs(new ApiError(429, 'Too many requests', 7_000))).toBe(7_000);
    expect(rateLimitWaitMs(new ApiError(429, { retryAfterMs: -1 }, 7_000))).toBe(7_000);
  });

  it('still waits after a 429 that names nothing', () => {
    expect(rateLimitWaitMs(new ApiError(429, undefined))).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);
    expect(rateLimitWaitMs(new ApiError(429, undefined, 0))).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);
  });

  it('has no wait for another failure', () => {
    expect(rateLimitWaitMs(new ApiError(503, body, 9_000))).toBeNull();
    expect(rateLimitWaitMs(new TypeError('offline'))).toBeNull();
  });
});
