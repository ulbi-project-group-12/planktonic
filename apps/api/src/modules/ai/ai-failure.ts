import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai';
import type { AiRequestErrorCode } from '@app/contracts';
import {
  AiAfterAnswerError,
  AiEmbedFailedError,
  AiResponseInvalidError,
  AiUnsentTimeoutError,
} from './ai-errors.js';
import type { AiTokens } from './ai-requests.repository.js';
import { parseRetryAfter, ProviderGateUnavailableError } from './provider-gate.js';

export interface AiFailure {
  code: AiRequestErrorCode;
  /** Whether the job's second attempt may help: a 5xx, a timeout of the call, a lost connection. */
  retryable: boolean;
}

/**
 * A 429 of the model's upstream, not of our key: this model is overloaded, the others are not. Also
 * ends a request that waited too long for another job to try such a model again.
 * Thrown only to a caller that has another model to ask (`AiChatRequest.fallback`). It carries no
 * provider text and no cause: either may echo the prompt.
 */
export class AiModelUnavailableError extends Error {
  readonly status = 429;

  constructor(
    readonly model: string,
    /** The response's `Retry-After`, when it named one. */
    readonly retryAfterMs?: number,
  ) {
    super(`AI model ${model} is rate-limited by its upstream provider`);
    this.name = 'AiModelUnavailableError';
  }
}

/**
 * A failure (`cause`) that came after tokens were spent, by this call or by an earlier model of the
 * chain. The one way tokens travel with an error of any class, a refusal of the gate included: read
 * the failure with {@link rootOf} and the tokens with {@link spentTokens}.
 */
export class AiTokensSpentError extends Error {
  /**
   * No second attempt: an earlier model gave a bad answer, which it would pay for again, or the
   * request has waited for overloaded models as long as it may.
   */
  readonly final: boolean;
  /** One of the calls behind these tokens did not say what it cost (UL-386). */
  readonly unmetered: boolean;

  constructor(
    readonly model: string | null,
    readonly tokensIn: number,
    readonly tokensOut: number,
    {
      cause,
      final = false,
      unmetered = false,
    }: { cause: unknown; final?: boolean; unmetered?: boolean },
  ) {
    super('AI call failed after tokens were spent', { cause });
    this.name = 'AiTokensSpentError';
    this.final = final;
    this.unmetered = unmetered;
  }
}

/**
 * The stored outcome of a failed generation: a contract code, never the provider's own message
 * (it may echo the prompt). 400/401/403/404/402 and `insufficient_quota` do not get better with a
 * retry (lead's decision 2026-12-09). A 429 never gets here from `AiProvider`: the provider gate
 * takes it ({@link asProviderThrottle}), or the model chain does ({@link AiModelUnavailableError}).
 */
export function classifyAiFailure(error: unknown): AiFailure {
  if (error instanceof AiTokensSpentError) {
    const failure = classifyAiFailure(error.cause);
    return error.final ? { ...failure, retryable: false } : failure;
  }
  if (error instanceof AiModelUnavailableError)
    return { code: 'ai.generation_failed', retryable: true };
  if (error instanceof AiResponseInvalidError)
    return { code: 'ai.generation_failed', retryable: false };
  if (error instanceof AiEmbedFailedError) return embedFailure(error);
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
 * A question that could not be embedded (UL-397): the provider was down or did not answer in time,
 * which may pass. Any other refusal is about the request or the account and does not.
 */
function embedFailure({ kind, status }: AiEmbedFailedError): AiFailure {
  if (status === 408 || kind === 'APIConnectionTimeoutError')
    return { code: 'ai.provider_timeout', retryable: true };
  if (status === undefined || status >= 500)
    return { code: 'ai.provider_unreachable', retryable: true };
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

/**
 * Whether a 429 is the refusal of the model's own provider, passed on by OpenRouter, and not our
 * key's limit: its body then names that provider in `error.metadata`. The fields come from
 * OpenRouter's documentation and are not verified on a live answer, so they are read as unknown
 * data. A null counts as absent; without any of them the 429 is our key's, and the job waits.
 */
export function isUpstreamThrottle(error: unknown): boolean {
  if (asProviderThrottle(error) === null) return false;
  // The SDK keeps the `error` object of the body in `APIError.error`.
  const metadata = field((error as APIError).error, 'metadata');
  return ['provider_name', 'provider_code', 'raw'].some((name) => {
    const value = field(metadata, name);
    return value !== undefined && value !== null && value !== '';
  });
}

/**
 * The failure a 200 carries in its body, as the error the same failure would be in the headers; null
 * for an answer. A provider that breaks off after the 200 was sent leaves `error` next to no
 * `choices`, or a choice with `error` and `finish_reason: "error"` beside a partial text
 * (OpenRouter's "Errors and Debugging"). `error.code` is the status it would have had.
 */
export function failureInBody(completion: unknown): APIError | null {
  const choice = firstChoice(completion);
  // An empty text, `false` or null beside a good answer is no failure.
  const error = [field(completion, 'error'), field(choice, 'error')].find(
    (value) =>
      (typeof value === 'object' && value !== null) || (typeof value === 'string' && value),
  );
  if (error === undefined && field(choice, 'finish_reason') !== 'error') return null;
  const code = Number(field(error, 'code'));
  const status = Number.isInteger(code) && code >= 400 && code < 600 ? code : 502;
  return APIError.generate(status, { error: error ?? {} }, undefined, new Headers());
}

/** The first choice of an answer, whatever the server put there. */
export function firstChoice(completion: unknown): unknown {
  const choices = field(completion, 'choices');
  return Array.isArray(choices) ? (choices as unknown[])[0] : undefined;
}

export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/**
 * What a failed call says about its model (UL-548):
 *
 * - `upstream_throttled`: its upstream refuses, for a while.
 * - `unavailable`: the model or the route to it is down (5xx, 408, a lost connection).
 * - `timeout`: the same, but the call's whole time is gone.
 * - `gone`: the provider does not know the model (404).
 * - `bad_answer`: it answered, with something that is not the JSON we asked for.
 * - `other`: not the model's fault (our limit, our configuration, the account, too small an output
 *   cap, a run that ended): another model would not help.
 */
export type AiModelFailure =
  'upstream_throttled' | 'unavailable' | 'gone' | 'timeout' | 'bad_answer' | 'other';

export function classifyModelFailure(error: unknown): AiModelFailure {
  if (error instanceof AiTokensSpentError) return classifyModelFailure(error.cause);
  if (error instanceof AiModelUnavailableError) return 'upstream_throttled';
  if (error instanceof AiResponseInvalidError)
    return error.problem === 'truncated' ? 'other' : 'bad_answer';
  if (error instanceof APIConnectionTimeoutError) return 'timeout';
  if (error instanceof APIConnectionError) return 'unavailable';
  if (error instanceof APIError && error.code !== 'insufficient_quota') {
    const status = (error as { status?: number }).status ?? 0;
    if (status === 404) return 'gone';
    if (status === 408 || status >= 500) return 'unavailable';
  }
  return 'other';
}

/** The failure itself, without the tokens it carries. */
export function rootOf(error: unknown): unknown {
  return error instanceof AiTokensSpentError ? error.cause : error;
}

/**
 * Tokens a failed call spent anyway, when the error knows them. `unmetered` when there may be more
 * (UL-386): the call was on its way when we stopped waiting (our limit, a cancel, the end of the
 * run), or it was answered without `usage`. A refusal of the provider and a lost connection count as
 * nothing spent.
 */
export function spentTokens(error: unknown): AiTokens {
  const { model, tokensIn, tokensOut, unmetered } = toldTokens(error);
  const cause = rootOf(error);
  const cutShort =
    (cause instanceof APIConnectionTimeoutError && !(cause instanceof AiUnsentTimeoutError)) ||
    cause instanceof APIUserAbortError;
  return {
    model,
    tokensIn,
    tokensOut,
    ...((cutShort || isUnmetered({ model, tokensIn, tokensOut, unmetered })) && {
      unmetered: true,
    }),
  };
}

function toldTokens(error: unknown): AiTokens {
  if (error instanceof AiAfterAnswerError) return error.spent;
  return error instanceof AiResponseInvalidError || error instanceof AiTokensSpentError
    ? error
    : { model: null, tokensIn: 0, tokensOut: 0 };
}

/** The numbers do not tell the whole cost: they say so, or a model answered and counted nothing. */
export function isUnmetered({ model, tokensIn, tokensOut, unmetered }: AiTokens): boolean {
  return unmetered === true || (model !== null && tokensIn + tokensOut === 0);
}
