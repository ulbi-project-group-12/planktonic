import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  type Type,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { AuthRequest } from '../auth.request.js';
import { ReauthService } from './reauth.service.js';

/**
 * Admits a request only when its session re-authenticated within the last 10 minutes
 * (ReauthService.requireRecent); otherwise 403 `auth.reauth_required`, and the client opens its
 * "confirm it is you" step (`POST /auth/reauth`) and repeats the request. Runs after the global
 * AuthGuard, which has set the user and the session.
 */
@Injectable()
export class RecentAuthGuard implements CanActivate {
  constructor(private readonly reauth: ReauthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user, sessionId } = context.switchToHttp().getRequest<AuthRequest>();
    if (!user || !sessionId) throw new UnauthorizedException();
    await this.reauth.requireRecent(user.id, sessionId);
    return true;
  }
}

/**
 * Marks a route that needs a recent re-authentication of the session (UL-484). `preconditions`
 * are guards that run first, so a request the route refuses anyway (2FA already on, no password)
 * gets that answer instead of a pointless "confirm it is you" step.
 */
export function RequireRecentAuth(...preconditions: Type<CanActivate>[]) {
  return applyDecorators(UseGuards(...preconditions, RecentAuthGuard));
}
