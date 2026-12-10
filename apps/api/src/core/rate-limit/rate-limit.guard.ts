import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { retryAfterSeconds } from '@app/contracts';
import type { RateLimitPolicy } from './rate-limit.policies.js';
import { rateLimitedException, UserRateLimits } from './user-rate-limits.js';

const RATE_LIMIT_POLICY = 'rateLimitPolicy';

interface LimitedRequest {
  user?: { id: string };
}

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * REST side of the per-user limits: counts the signed-in caller against `policy` before the
 * handler runs. Over the limit the route answers `429` with the contracts' `RateLimitedResponse`
 * and `Retry-After` in whole seconds (RFC 9110 §10.2.3). Route guards run after the global
 * AuthGuard, so the caller is known; the request does not reach validation or the handler, so a
 * refused send stores nothing.
 *
 *   @Post() @RateLimit('message.send') create(...) {}
 */
export function RateLimit(policy: RateLimitPolicy) {
  return applyDecorators(SetMetadata(RATE_LIMIT_POLICY, policy), UseGuards(RateLimitGuard));
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limits: UserRateLimits,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = this.reflector.get<RateLimitPolicy | undefined>(
      RATE_LIMIT_POLICY,
      context.getHandler(),
    );
    if (!policy) return true;
    const http = context.switchToHttp();
    const { user } = http.getRequest<LimitedRequest>();
    if (!user) throw new UnauthorizedException();

    const decision = await this.limits.consume(policy, user.id);
    if (decision.allowed) return true;
    http
      .getResponse<HeaderResponse>()
      .setHeader('Retry-After', String(retryAfterSeconds(decision.retryAfterMs)));
    throw rateLimitedException(decision.retryAfterMs);
  }
}
