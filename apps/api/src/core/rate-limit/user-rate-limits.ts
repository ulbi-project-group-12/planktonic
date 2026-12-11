import { HttpException, Inject, Injectable } from '@nestjs/common';
import { RATE_LIMITED_CODE, type RateLimitedResponse } from '@app/contracts';
import { errorBody } from '../errors/api-error.js';
import {
  RATE_LIMIT_POLICIES_TOKEN,
  type RateLimitPolicies,
  type RateLimitPolicy,
} from './rate-limit.policies.js';
import type { RateLimitDecision } from './rate-limit.store.js';
import { RateLimiter } from './rate-limiter.js';

/** The body of a refusal, the same for a REST `429` and a socket ack (contracts `rate-limit.ts`). */
export function rateLimitedBody(retryAfterMs: number): RateLimitedResponse {
  return {
    ...errorBody(429, RATE_LIMITED_CODE),
    statusCode: 429,
    code: RATE_LIMITED_CODE,
    retryAfterMs: Math.max(1, Math.ceil(retryAfterMs)),
  };
}

export function rateLimitedException(retryAfterMs: number): HttpException {
  return new HttpException(rateLimitedBody(retryAfterMs), 429);
}

/**
 * Per-user limits by policy name (rate-limit.policies.ts), on the shared Redis counters of
 * RateLimiter. Each window of a policy is its own bucket keyed by the user, and all of a policy's
 * buckets are checked and counted in one script, so a hit refused by one window costs the others
 * nothing. A Redis failure is not a refusal: RateLimiter throws 503 for it.
 */
@Injectable()
export class UserRateLimits {
  constructor(
    private readonly limiter: RateLimiter,
    @Inject(RATE_LIMIT_POLICIES_TOKEN) private readonly policies: RateLimitPolicies,
  ) {}

  consume(policy: RateLimitPolicy, userId: string): Promise<RateLimitDecision> {
    return this.limiter.consume(
      this.policies[policy].map(({ limit, windowMs }) => ({
        scope: `user:${policy}:${String(windowMs)}`,
        subject: userId,
        limit,
        windowMs,
      })),
    );
  }

  /** `consume`, throwing the `429` of the contracts when the policy refuses. */
  async enforce(policy: RateLimitPolicy, userId: string): Promise<void> {
    const decision = await this.consume(policy, userId);
    if (!decision.allowed) throw rateLimitedException(decision.retryAfterMs);
  }
}
