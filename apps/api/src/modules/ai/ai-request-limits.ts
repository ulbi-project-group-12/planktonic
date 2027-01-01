import { HttpException, Logger } from '@nestjs/common';
import {
  AI_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_QUOTA_EXHAUSTED_CODE,
  AI_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  type AiDailyRequestsExhaustedResponse,
  type AiKind,
  type AiQuotaExhaustedResponse,
  type AiTokenBudgetExhaustedResponse,
  errorMessage,
} from '@app/contracts';
import { apiError, statusText } from '../../core/errors/api-error.js';
import type { AttemptDecision } from '../../core/rate-limit/rate-limit.store.js';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { rateLimitedException } from '../../core/rate-limit/user-rate-limits.js';
import type { SettingsService } from '../../core/settings/settings.service.js';
import type { ChatGate } from './ai-chat-gate.js';
import { AiDayFullError, AiRunLostError } from './ai-errors.js';
import type { AiPriority } from './ai-priority.js';
import { type AiBudgetDecision, type AiTokenBudget, reserveTokensOf } from './ai-token-budget.js';
import type { ProviderGate } from './provider-gate.js';

// The limits a person meets when they ask the AI for something, for every route that does.

const logger = new Logger('AiRequestLimits');

/**
 * `429 ai.quota_exhausted` once the daily quota behind `chat` (the shared one, or that of the own
 * provider of the workspace) is spent, or the provider asked for a pause
 * longer than `maxWaitMs`, the longest the request may wait (one that crosses midnight UTC outlasts
 * the day's mark). Fails open without Redis (unlike the per-user limit): the worker's gate
 * still protects the provider.
 */
export async function spentDayRefusal(
  providerGate: Pick<ProviderGate, 'peek'>,
  { key, limits }: ChatGate,
  priority: AiPriority,
  maxWaitMs: number,
): Promise<HttpException | null> {
  const gate = await providerGate.peek(key, priority, { limits }).catch(() => null);
  if (gate === null || gate.allowed) return null;
  const longPause = gate.reason === 'cooldown' && gate.retryInMs > maxWaitMs;
  if (gate.reason !== 'day' && !longPause) return null;
  return spentDay(
    AI_QUOTA_EXHAUSTED_CODE,
    gate.retryInMs,
    gate.resetAt ?? Date.now() + gate.retryInMs,
  );
}

/** The own provider that is to answer, as far as the limits go; null for the shared one. */
export type OwnDay = Pick<NonNullable<ChatGate['own']>, 'dailyTokenBudget'> | null;

interface CountedRequest {
  id: string;
  userId: string;
  workspaceId: string;
  kind: AiKind;
}

/** What a request takes from the day of its provider, and how much that day has. */
function dayOf(
  settings: Pick<SettingsService, 'get'>,
  { id, userId, workspaceId, kind }: CountedRequest,
  own: OwnDay,
) {
  return [
    { id, userId, workspaceId, tokens: reserveTokensOf(kind), ...(own && { own: true }) },
    {
      ...settings.get('ai.token_budgets'),
      ...(own && { perWorkspacePerDay: own.dailyTokenBudget }),
    },
    { ...settings.get('ai.user_limits'), ...(own && { perWorkspacePerDay: null }) },
  ] as const;
}

/**
 * Before a run asks a provider: has the request counted in the day of that one (UL-950). It may have
 * been asked while its workspace had another, or so long ago that its reservation is gone. Throws
 * {@link AiDayFullError} when that day has no room; then nothing may be sent. `spent`: the tokens of its
 * earlier runs.
 *
 * `isRunning` asks the stored row whether the request is still this run's. One that is over is not
 * counted again: {@link AiRunLostError}. A row that ends after the answer is settled by its run, which
 * comes after this.
 */
export async function countInDay(
  budget: Pick<AiTokenBudget, 'move'>,
  settings: Pick<SettingsService, 'get'>,
  request: CountedRequest,
  own: OwnDay,
  spent: number,
  isRunning: () => Promise<boolean>,
): Promise<void> {
  if (!(await isRunning())) throw new AiRunLostError();
  const decision = await budget.move(...dayOf(settings, request, own), spent);
  if (!decision.allowed) {
    throw new AiDayFullError(DAILY_LIMIT_CODES[decision.limit][decision.spent]);
  }
}

/**
 * Counts a new request in the day of its author and of the workspace, both its tokens (UL-386) and
 * itself (UL-1074), or says which limit is reached; then nothing is counted. Every
 * priority: these limits bound what one person takes from the others, and waiting does not bring it
 * back. With an own provider (UL-950) the workspace has the token budget its owner set, no number of
 * requests, and counts apart from what it asked the shared one; a person keeps both limits in it.
 * Without Redis nobody knows what is left, and the request could not be queued either: 503.
 */
export async function dailyRefusal(
  budget: Pick<AiTokenBudget, 'reserve' | 'release'>,
  settings: Pick<SettingsService, 'get'>,
  request: CountedRequest,
  { own }: ChatGate,
): Promise<HttpException | null> {
  let decision: AiBudgetDecision;
  try {
    decision = await budget.reserve(...dayOf(settings, request, own));
  } catch (error) {
    logger.warn(`AI token budget was not read: ${String(error)}`);
    // Only the answer may be lost: then a request that never was is counted.
    await budget.release(request.id);
    throw apiError(503, 'service.unavailable');
  }
  if (decision.allowed) return null;
  return spentDay(
    DAILY_LIMIT_CODES[decision.limit][decision.spent],
    decision.retryAfterMs,
    decision.resetAt,
  );
}

/**
 * The per-user limit (UL-385), counted in Redis for all replicas: over it, 429 with
 * retryAfterMs at once; nothing is stored or queued.
 */
export async function enforceAiRequestLimit(
  limiter: Pick<RateLimiter, 'consume'>,
  settings: Pick<SettingsService, 'get'>,
  userId: string,
): Promise<void> {
  const decision = await limiter.consume(aiRequestBuckets(settings, userId));
  if (!decision.allowed) throw rateLimitedException(decision.retryAfterMs);
}

/** The same limit, for a request that may turn out not to be new: `release` gives its place back. */
export function takeAiRequestPlace(
  limiter: Pick<RateLimiter, 'consumeAttempt'>,
  settings: Pick<SettingsService, 'get'>,
  userId: string,
): Promise<AttemptDecision> {
  return limiter.consumeAttempt(aiRequestBuckets(settings, userId));
}

function aiRequestBuckets(settings: Pick<SettingsService, 'get'>, userId: string) {
  return settings.get('rate_limits.ai_request').map(({ limit, windowMs }) => ({
    scope: `ai:request:${String(windowMs)}`,
    subject: userId,
    limit,
    windowMs,
  }));
}

const DAILY_LIMIT_CODES = {
  TOKENS: {
    USER: AI_TOKEN_BUDGET_EXHAUSTED_CODE,
    WORKSPACE: AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  },
  REQUESTS: {
    USER: AI_DAILY_REQUESTS_EXHAUSTED_CODE,
    WORKSPACE: AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  },
} as const;

/** The 429 of a limit that comes back at `resetAt`, whichever it is. */
function spentDay(
  code: (
    AiQuotaExhaustedResponse | AiTokenBudgetExhaustedResponse | AiDailyRequestsExhaustedResponse
  )['code'],
  retryAfterMs: number,
  resetAt: number,
): HttpException {
  const body = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    error: statusText(429),
    retryAfterMs: Math.max(1, Math.ceil(retryAfterMs)),
    resetAt: new Date(resetAt).toISOString(),
  } satisfies Omit<AiQuotaExhaustedResponse, 'code'> & { code: string };
  return new HttpException(body, 429);
}
