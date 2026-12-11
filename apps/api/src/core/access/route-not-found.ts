import { NotFoundException } from '@nestjs/common';

/**
 * Exactly what Nest answers for a path no controller serves (`Cannot GET /admin/...`): a platform
 * route must not tell a non-admin that it exists (ADR-0007 §2, P-4). Shared by `AccessGuard` and
 * the global `AuthGuard`, which refuses an unconfirmed address before any access rule runs.
 */
export function routeNotFound({
  method,
  originalUrl,
}: {
  method?: string;
  originalUrl?: string;
}): NotFoundException {
  return new NotFoundException(`Cannot ${method ?? 'GET'} ${originalUrl ?? '/'}`);
}
