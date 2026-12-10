import type { AuthRequest } from './auth.request.js';
import type { ImpersonatedRequest } from './impersonation-audit.repository.js';

/** What the journal keeps of a request of an impersonation session: method, template, path ids. */
export function impersonatedRequest(request: AuthRequest): ImpersonatedRequest {
  const route = typeof request.route?.path === 'string' ? request.route.path : '(unmatched)';
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.params ?? {})) {
    if (typeof value === 'string') params[name] = value.slice(0, 200);
  }
  const id = request.id;
  return {
    method: (request.method ?? 'GET').toUpperCase(),
    route,
    params,
    sessionId: request.sessionId ?? null,
    requestId: typeof id === 'string' || typeof id === 'number' ? String(id) : null,
    ip: request.ip ?? null,
    userAgent: request.headers['user-agent'] ?? null,
  };
}
