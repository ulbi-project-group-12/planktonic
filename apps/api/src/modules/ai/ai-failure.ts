import { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai';
import type { AiRequestErrorCode } from '@app/contracts';
import { AiAfterAnswerError, AiResponseInvalidError } from './ai-errors.js';
import { parseRetryAfter, ProviderGateUnavailableError } from './provider-gate.js';

export interface AiFailure {
  code: AiRequestErrorCode;
  /** Whether the job's second attempt may help: a 5xx, a timeout of the call, a lost connection. */
  retryable: boolean;
}

/**
 * The stored outcome of a failed generation: a contract code, never the provider's own message
 * (it may echo the prompt). 400/401/403/404/402 and `insufficient_quota` do not get better with a
 * retry (lead's decision 2026-12-09). A 429 never gets here from `AiProvider`: the provider gate
 * takes it ({@link asProviderThrottle}).
 */
export function classifyAiFailure(error: unknown): AiFailure {
  if (error instanceof AiResponseInvalidError)
    return { code: 'ai.generation_failed', retryable: false };
  // Nothing was sent: our Redis did not answer.
  if (error instanceof ProviderGateUnavailableError)
    return { code: 'ai.generation_failed', retryable: true };
  if (error instanceof APIConnectionTimeoutError)
    return { code: 'ai.provider_timeout', retryable: true };
  if (error instanceof APIConnectionError)
    return { code: 'ai.provider_unreachable', retryable: true };
  if (error instanceof APIError) {
    const status = (error as { status?: number }).status ?? 0;
    if (error.code === 'insufficient_quota')
      return { code: 'ai.generation_failed', retryable: false };
    if (status === 401 || status === 403)
      return { code: 'ai.provider_unauthorized', retryable: false };
    if (status === 404) return { code: 'ai.provider_model_not_found', retryable: false };
    if (status === 408) return { code: 'ai.provider_timeout', retryable: true };
    if (status === 429 || status >= 500) return { code: 'ai.generation_failed', retryable: true };
    return { code: 'ai.generation_failed', retryable: false };
  }
  return { code: 'ai.generation_failed', retryable: false };
}

/**
 * A 429 that asks to slow down, with its `Retry-After` when it names one; null for anything else,
 * `insufficient_quota` included (a 429 that no wait will cure).
 */
export function asProviderThrottle(error: unknown): { retryAfterMs?: number } | null {
  if (!(error instanceof APIError)) return null;
  const { status, headers, code } = error as {
    status?: number;
    headers?: Headers;
    code?: string | null;
  };
  if (status !== 429 || code === 'insufficient_quota') return null;
  return { retryAfterMs: parseRetryAfter(headers?.get('retry-after'), Date.now()) };
}

/** Tokens a failed call spent anyway, when the error knows them. */
export function spentTokens(error: unknown): {
  model: string | null;
  tokensIn: number;
  tokensOut: number;
} {
  return error instanceof AiResponseInvalidError || error instanceof AiAfterAnswerError
    ? { model: error.model, tokensIn: error.tokensIn, tokensOut: error.tokensOut }
    : { model: null, tokensIn: 0, tokensOut: 0 };
}
