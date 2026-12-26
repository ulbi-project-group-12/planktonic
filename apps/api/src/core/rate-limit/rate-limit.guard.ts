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
import type { RateLimitPolicy } from './rate-limit.policies.js';
import { rateLimitedException, UserRateLimits } from './user-rate-limits.js';

const RATE_LIMIT_POLICY = 'rateLimitPolicy';

interface LimitedRequest {
  user?: { id: string };
}

/**
 * REST side of the per-user limits, for a route where every request counts (UL-418: upload URLs):
 * counts the signed-in caller against `policy` before the handler runs. Over the limit the
 * route answers `429` with the contracts' `RateLimitedResponse`; ApiExceptionFilter adds
 * `Retry-After` in whole seconds (RFC 9110 §10.2.3). Route guards run after the global AuthGuard,
 * so the caller is known. Message sends count in MessagesService instead, after the idempotent
 * retry lookup, so a retry of a stored message is never refused; AI requests count in
 * AiRequestsService through RateLimiter for the same reason.
 *
 *   @Post() @RateLimit('upload') createUploadUrl(...) {}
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
    const { user } = context.switchToHttp().getRequest<LimitedRequest>();
    if (!user) throw new UnauthorizedException();

    const decision = await this.limits.consume(policy, user.id);
    if (decision.allowed) return true;
    throw rateLimitedException(decision.retryAfterMs);
  }
}
