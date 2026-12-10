import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { concatMap, type Observable } from 'rxjs';
import { ActorContext } from '../../core/access/actor-context.js';
import type { AuthRequest } from '../auth/auth.request.js';
import { ImpersonationAuditor } from '../auth/impersonation-audit.repository.js';
import { impersonatedRequest } from '../auth/impersonated-request.js';

/**
 * ADR-0007 §7.10: every successful request of an impersonation session is one audit record,
 * written before the response leaves. A record that cannot be written fails the request: an
 * impersonation read nobody can trace is not served.
 */
@Injectable()
export class ImpersonationRequestInterceptor implements NestInterceptor {
  constructor(private readonly auditor: ImpersonationAuditor) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const impersonation = ActorContext.impersonation();
    if (!impersonation || context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const userId = request.user?.id;
    return next.handle().pipe(
      concatMap(async (body: unknown) => {
        if (userId) {
          await this.auditor.record(impersonation, userId, 'request', impersonatedRequest(request));
        }
        return body;
      }),
    );
  }
}
