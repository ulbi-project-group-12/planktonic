import { GithubRateLimitResponseSchema } from '@app/contracts';
import { getApiErrorCode, isApiError } from '@/shared/api';

export type GithubFailure =
  | { kind: 'ticketInvalid' }
  | { kind: 'rateLimited'; retryAfterSeconds: number }
  | { kind: 'unavailable' }
  | { kind: 'deactivated' }
  | { kind: 'server' }
  | { kind: 'network' };

/** What went wrong with spending the sign-in ticket, in the terms the screen shows. */
export function classifyFailure(error: unknown): GithubFailure {
  if (!isApiError(error)) return { kind: 'network' };
  if (error.status === 429) {
    const limit = GithubRateLimitResponseSchema.safeParse(error.body);
    return {
      kind: 'rateLimited',
      retryAfterSeconds: limit.success ? limit.data.retryAfterSeconds : 60,
    };
  }
  const code = getApiErrorCode(error)?.code;
  if (code === 'auth.github_ticket_invalid' || error.status === 400)
    return { kind: 'ticketInvalid' };
  if (code === 'auth.unauthorized' || error.status === 401) return { kind: 'deactivated' };
  if (error.status === 503) return { kind: 'unavailable' };
  return { kind: 'server' };
}
