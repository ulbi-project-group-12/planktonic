import type { AdminRequestFacts } from './admin-mode.service.js';

export interface AdminHttpRequest {
  id?: unknown;
  ip?: string;
  headers: { 'user-agent'?: string };
}

/** The request facts an audit row keeps: pino-http's request id, the client IP and User-Agent. */
export function adminRequestFacts(request: AdminHttpRequest): AdminRequestFacts {
  return {
    requestId:
      typeof request.id === 'string' || typeof request.id === 'number' ? String(request.id) : null,
    ip: request.ip ?? null,
    userAgent: request.headers['user-agent'] ?? null,
  };
}
