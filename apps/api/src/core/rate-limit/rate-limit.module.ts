import { ConfigModule } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { RateLimitGuard } from './rate-limit.guard.js';
import { RATE_LIMIT_POLICIES, RATE_LIMIT_POLICIES_TOKEN } from './rate-limit.policies.js';
import { RateLimiter } from './rate-limiter.js';
import { UserRateLimits } from './user-rate-limits.js';

@Module({
  imports: [ConfigModule],
  providers: [
    RateLimiter,
    UserRateLimits,
    RateLimitGuard,
    { provide: RATE_LIMIT_POLICIES_TOKEN, useValue: RATE_LIMIT_POLICIES },
  ],
  exports: [RateLimiter, UserRateLimits, RateLimitGuard],
})
export class RateLimitModule {}
