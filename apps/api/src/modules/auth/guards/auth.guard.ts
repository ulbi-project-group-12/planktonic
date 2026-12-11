import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessMetadata, type RouteAccess } from '../../../core/access/access.metadata.js';
import { routeNotFound } from '../../../core/access/route-not-found.js';
import { apiError } from '../../../core/errors/api-error.js';
import { ActorContext, type ImpersonationActor } from '../../../core/access/actor-context.js';
import { impersonationVerdict } from '../../../core/access/impersonation-policy.js';
import { AccessTokenVerifier } from '../access-token.verifier.js';
import { ImpersonationAuditor } from '../impersonation-audit.repository.js';
import { impersonatedRequest } from '../impersonated-request.js';
import type { AuthRequest } from '../auth.request.js';
import { ALLOW_UNVERIFIED_EMAIL_KEY } from '../decorators/allow-unverified-email.decorator.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly verifier: AccessTokenVerifier,
    private readonly reflector: Reflector,
    @Optional() private readonly auditor?: ImpersonationAuditor,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthRequest>();
    const token = /^Bearer +([^\s,]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const access = await this.verifier.verify(token);
    if (!access) {
      throw new UnauthorizedException();
    }

    // UL-158: an account that has not confirmed its address gets the confirmation routes and
    // the profile, nothing else. Without this the gate would be cosmetic: the same routes are
    // one curl away. The check reads the user row fresh on every request (the verifier does),
    // so spending the letter's token unlocks the account with the very next one.
    if (!access.user.emailVerified) {
      const allowUnverified = this.reflector.getAllAndOverride<boolean>(
        ALLOW_UNVERIFIED_EMAIL_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (!allowUnverified) {
        // A platform route answers like a missing path to anyone without the platform permission
        // (ADR-0007 §2), and an unconfirmed account never holds one: the role is granted only to a
        // confirmed address. Refusing with email_not_verified here would reveal the route.
        const rule = this.reflector.getAllAndOverride<RouteAccess | undefined>(AccessMetadata.KEY, [
          context.getHandler(),
          context.getClass(),
        ]);
        if (rule?.kind === 'platform') throw routeNotFound(request);
        throw apiError(403, 'auth.email_not_verified');
      }
    }

    request.user = access.user;
    request.sessionId = access.sessionId;
    if (access.impersonation) {
      await this.admitImpersonation(request, access.user.id, access.impersonation);
    }
    return true;
  }

  /**
   * ADR-0007 §7.3: an impersonation session reads, never writes, and never reaches the sensitive
   * routes (impersonation-policy.ts). The request scope learns who really acts, so every reading
   * rule hides PRIVATE, DM and GROUP (§7.4). A refusal is journaled before it is answered.
   */
  private async admitImpersonation(
    request: AuthRequest,
    userId: string,
    impersonation: ImpersonationActor,
  ): Promise<void> {
    // Fail closed: without the journal (a test module without ImpersonationModule) nothing is served.
    if (!this.auditor) throw new UnauthorizedException();
    ActorContext.setImpersonation(impersonation);
    const facts = impersonatedRequest(request);
    const verdict = impersonationVerdict(facts.method, facts.route);
    if (verdict === 'allow') return;
    const code = verdict === 'read_only' ? 'impersonation.read_only' : 'impersonation.forbidden';
    await this.auditor.record(impersonation, userId, 'refused', facts, code);
    throw apiError(403, code);
  }
}
