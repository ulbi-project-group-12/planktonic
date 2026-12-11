import { describe, expect, it } from 'vitest';
import { isErrorCode } from './errors.js';
import {
  RATE_LIMITED_CODE,
  RateLimitedAck,
  RateLimitedResponse,
  retryAfterSeconds,
} from './rate-limit.js';

const BODY = {
  statusCode: 429,
  code: RATE_LIMITED_CODE,
  message: 'Too many requests, retry later',
  error: 'Too Many Requests',
  retryAfterMs: 1_250,
};

describe('rate-limit contract', () => {
  it('uses a code from the error catalogue', () => {
    expect(isErrorCode(RATE_LIMITED_CODE)).toBe(true);
  });

  it('accepts the REST body and the same body inside a socket ack', () => {
    expect(RateLimitedResponse.parse(BODY)).toEqual(BODY);
    expect(RateLimitedAck.parse({ error: BODY })).toEqual({ error: BODY });
  });

  it('needs a positive whole retryAfterMs', () => {
    expect(RateLimitedResponse.safeParse({ ...BODY, retryAfterMs: 0 }).success).toBe(false);
    expect(RateLimitedResponse.safeParse({ ...BODY, retryAfterMs: 1.5 }).success).toBe(false);
  });

  it('rounds the wait up to whole seconds, at least one', () => {
    expect(retryAfterSeconds(1)).toBe(1);
    expect(retryAfterSeconds(1_000)).toBe(1);
    expect(retryAfterSeconds(1_001)).toBe(2);
    expect(retryAfterSeconds(0)).toBe(1);
  });
});
