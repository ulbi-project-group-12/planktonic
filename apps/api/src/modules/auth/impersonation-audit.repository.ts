import { Injectable } from '@nestjs/common';
import { ActorContext, type ImpersonationActor } from '../../core/access/actor-context.js';
import type { ImpersonationRefusals } from '../../core/access/impersonation-refusals.js';
import { AuditService } from '../../core/audit/audit.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { AuthRequest } from './auth.request.js';
import { impersonatedRequest } from './impersonated-request.js';

export interface ImpersonatedRequest {
  method: string;
  /** The route template (`/api/channels/:channelId/messages`), never the concrete URL. */
  route: string;
  /** Path parameters only: ids, slugs and keys. No query and no body (ADR-0007 §6). */
  params: Record<string, string>;
  /** The impersonation session the request came with. */
  sessionId?: string | null;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * The journal of an impersonation session (UL-550, ADR-0007 §7.10): every successful read and every
 * refusal is one audit record, written before the response leaves (fail closed: a lost record
 * fails the request). Records name the route template and the resource ids, never texts.
 */
@Injectable()
export class ImpersonationAuditor implements ImpersonationRefusals {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** For guards of core, which know the request only as the session AuthGuard admitted. */
  async refused(request: AuthRequest, code: string): Promise<void> {
    const impersonation = ActorContext.impersonation();
    if (!impersonation || !request.user) return;
    const facts = impersonatedRequest(request);
    await this.record(impersonation, request.user.id, 'refused', facts, code);
  }

  async record(
    impersonation: ImpersonationActor,
    targetUserId: string,
    outcome: 'request' | 'refused',
    request: ImpersonatedRequest,
    refusal?: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.audit.record(tx, {
        actor: {
          kind: 'user',
          userId: impersonation.adminUserId,
          sessionId: impersonation.parentSessionId,
        },
        action: `impersonation.${outcome}`,
        target: { type: 'impersonation', id: impersonation.id },
        subjectUserId: targetUserId,
        impersonationId: impersonation.id,
        maskFieldNames: false,
        request: {
          requestId: request.requestId ?? null,
          ip: request.ip ?? null,
          userAgent: request.userAgent ?? null,
        },
        meta: {
          method: request.method,
          route: request.route,
          resourceIds: request.params,
          impersonationSessionId: request.sessionId ?? null,
          ...(refusal ? { refusal } : {}),
        },
      });
    });
  }
}
