import {
  AI_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_QUOTA_EXHAUSTED_CODE,
  AI_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
} from '@app/contracts';
import { getApiErrorCode, hasApiStatus, isApiError } from '@/shared/api';

/** The refusals that last until a time of day, each with its key under `ai.form.limit`. */
const LIMIT_KEYS = {
  [AI_QUOTA_EXHAUSTED_CODE]: 'quota',
  [AI_TOKEN_BUDGET_EXHAUSTED_CODE]: 'tokens',
  [AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE]: 'workspaceTokens',
  [AI_DAILY_REQUESTS_EXHAUSTED_CODE]: 'requests',
  [AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE]: 'workspaceRequests',
} as const;

const MINUTE_MS = 60_000;

/** Which day limit refused the question and when its count starts over; `null` if not known. */
export function quotaReset(
  error: unknown,
): { limit: (typeof LIMIT_KEYS)[keyof typeof LIMIT_KEYS]; at: Date } | null {
  if (!isApiError(error) || !hasApiStatus(error, 429)) return null;
  const code = getApiErrorCode(error)?.code ?? '';
  if (!Object.hasOwn(LIMIT_KEYS, code)) return null;
  const { resetAt } = error.body as { resetAt?: unknown };
  const time = typeof resetAt === 'string' ? Date.parse(resetAt) : Number.NaN;
  if (Number.isNaN(time)) return null;
  // Rounded up: the minute named must not come before the reset.
  return {
    limit: LIMIT_KEYS[code as keyof typeof LIMIT_KEYS],
    at: new Date(Math.ceil(time / MINUTE_MS) * MINUTE_MS),
  };
}
