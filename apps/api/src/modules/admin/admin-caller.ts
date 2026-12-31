import type { Prisma } from '../../generated/prisma/client.js';
import { platformVerdict } from '../../core/access/access.service.js';
import type { PlatformPermission } from '../../core/access/platform-permissions.js';
import { platformRefusal } from '../../core/access/platform-refusal.js';
import { apiError } from '../../core/errors/api-error.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import type { AdminRequestFacts } from './admin-mode.service.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';
import type { AdminUserActionsRepository } from './admin-user-actions.repository.js';

export type CallerRequest = AdminHttpRequest & { method?: string; originalUrl?: string };

/** The platform admin behind a request that changes something. */
export interface AdminCaller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
  /** Only for a refusal that hides the route: it names the path, as for a path nobody serves. */
  route: { method?: string; originalUrl?: string };
}

export function callerOf(
  admin: AuthenticatedUser,
  sessionId: string,
  request: CallerRequest,
): AdminCaller {
  return {
    userId: admin.id,
    sessionId,
    request: adminRequestFacts(request),
    route: { method: request.method, originalUrl: request.originalUrl },
  };
}

/**
 * The guard let the request in, but the admin may have lost the role, the second factor, Admin
 * Mode or the session since: asked again under the lock, with the guard's own answers.
 */
export async function checkLockedCaller(
  repository: Pick<AdminUserActionsRepository, 'lockCaller'>,
  tx: Prisma.TransactionClient,
  permission: PlatformPermission,
  { userId, sessionId, route }: AdminCaller,
): Promise<void> {
  const caller = await repository.lockCaller(tx, userId, sessionId);
  if (!caller) throw apiError(401, 'auth.unauthorized');
  const verdict = platformVerdict(permission, caller);
  if (verdict !== 'granted') throw platformRefusal(verdict, route);
}
