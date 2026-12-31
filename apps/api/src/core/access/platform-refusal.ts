import type { HttpException } from '@nestjs/common';
import { apiError } from '../errors/api-error.js';
import type { PlatformAccess } from './platform-permissions.js';
import { routeNotFound } from './route-not-found.js';

/** The answer of a platform route to a refused caller, from the guard and from a later check. */
export function platformRefusal(
  verdict: Exclude<PlatformAccess, 'granted'>,
  request: { method?: string; originalUrl?: string },
): HttpException {
  if (verdict === 'two_factor_required') return apiError(403, 'platform.two_factor_required');
  if (verdict === 'admin_mode_required') return apiError(403, 'platform.admin_mode_required');
  return routeNotFound(request);
}
