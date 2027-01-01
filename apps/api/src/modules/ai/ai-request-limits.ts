import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { rateLimitedException } from '../../core/rate-limit/user-rate-limits.js';
import type { SettingsService } from '../../core/settings/settings.service.js';

/**
 * The per-user limit (UL-385), counted in Redis for all replicas: over it, 429 with
 * retryAfterMs at once; nothing is stored or queued.
 */
export async function enforceAiRequestLimit(
  limiter: Pick<RateLimiter, 'consume'>,
  settings: Pick<SettingsService, 'get'>,
  userId: string,
): Promise<void> {
  const decision = await limiter.consume(
    settings.get('rate_limits.ai_request').map(({ limit, windowMs }) => ({
      scope: `ai:request:${String(windowMs)}`,
      subject: userId,
      limit,
      windowMs,
    })),
  );
  if (!decision.allowed) throw rateLimitedException(decision.retryAfterMs);
}
