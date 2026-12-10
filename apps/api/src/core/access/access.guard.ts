import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { z } from 'zod';
import { AccessMetadata, type RouteAccess } from './access.metadata.js';
import { AccessService } from './access.service.js';
import { apiError } from '../errors/api-error.js';

interface AccessRequest {
  user?: { id: string };
  params?: Record<string, string | undefined>;
  method?: string;
  originalUrl?: string;
}

/**
 * Exactly what Nest answers for a path no controller serves (`Cannot GET /admin/...`): a platform
 * route must not tell a non-admin that it exists (ADR-0007 §2, P-4).
 */
function routeNotFound({ method, originalUrl }: AccessRequest): NotFoundException {
  return new NotFoundException(`Cannot ${method ?? 'GET'} ${originalUrl ?? '/'}`);
}

const workspaceIdSchema = z.uuid();

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<RouteAccess | undefined>(AccessMetadata.KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!rule) return false;

    const request = context.switchToHttp().getRequest<AccessRequest>();
    const { user, params } = request;
    if (!user) throw new UnauthorizedException();

    if (rule.kind === 'authenticated') return true;
    if (rule.kind === 'permission') return this.access.can(user, rule.permission);
    if (rule.kind === 'platform') {
      const verdict = await this.access.platformAccess(user, rule.permission);
      if (verdict === 'hidden') throw routeNotFound(request);
      if (verdict === 'two_factor_required') throw apiError(403, 'platform.two_factor_required');
      return true;
    }

    const workspaceId = workspaceIdSchema.safeParse(params?.[rule.param ?? 'workspaceId']);
    if (!workspaceId.success)
      throw apiError(400, 'request.invalid', { message: 'Invalid workspace ID' });

    const allowed = await this.access.can(user, rule.permission, { workspaceId: workspaceId.data });
    if (allowed) return true;

    if (!(await this.access.getWorkspaceRole(user, workspaceId.data))) {
      throw apiError(404, 'workspace.not_found');
    }
    return false;
  }
}
