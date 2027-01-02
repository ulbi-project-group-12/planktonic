// UL-384: what a failed generation stores, and whether the job's second attempt may run.
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai';
import { describe, expect, it } from 'vitest';
import {
  AiAccessLostError,
  AiAfterAnswerError,
  AiAnswerLostError,
  AiEmbedFailedError,
  AiEmbedNotConfiguredError,
  AiEmbedResponseInvalidError,
  AiPromptTooLongError,
  AiResponseInvalidError,
  AiSourceGoneError,
  AiRunLostError,
  AiUnsentTimeoutError,
} from './ai-errors.js';
import {
  AiModelRefusedError,
  AiModelUnavailableError,
  AiTokensSpentError,
  asModelRefusal,
  asProviderThrottle,
  classifyAiFailure,
  classifyModelFailure,
  isUnmetered,
  isUpstreamThrottle,
  spentTokens,
} from './ai-failure.js';
import { ProviderGateBusyError, ProviderGateUnavailableError } from './provider-gate.js';

function httpError(status: number, body: object = {}): APIError {
  return APIError.generate(
    status,
    { error: body },
    'provider text that may echo the prompt',
    new Headers(),
  );
}

describe('classifyAiFailure', () => {
  it.each([
    [httpError(401), 'ai.provider_unauthorized', false],
    [httpError(403), 'ai.provider_unauthorized', false],
    [httpError(404), 'ai.provider_model_not_found', false],
    [httpError(400), 'ai.generation_failed', false],
    [httpError(402), 'ai.generation_failed', false],
    [httpError(429, { code: 'insufficient_quota' }), 'ai.generation_failed', false],
    [httpError(429), 'ai.generation_failed', true],
    [httpError(500), 'ai.generation_failed', true],
    [httpError(503), 'ai.generation_failed', true],
    [new APIConnectionTimeoutError(), 'ai.provider_timeout', true],
    [new AiUnsentTimeoutError(), 'ai.provider_timeout', true],
    [new APIConnectionError({ message: 'socket hang up' }), 'ai.provider_unreachable', true],
    [new AiResponseInvalidError('not_json', 'm', 10, 5), 'ai.generation_failed', false],
    [new ProviderGateUnavailableError(), 'ai.generation_failed', true],
    [new Error('bug'), 'ai.generation_failed', false],
    [new AiPromptTooLongError(8_000), 'ai.generation_failed', false],
    [new AiModelUnavailableError('m'), 'ai.generation_failed', true],
    [new AiSourceGoneError(), 'ai.source_gone', false],
    // Deleted between two models: the first one was paid.
    [
      new AiTokensSpentError('m', 1, 1, { cause: new AiSourceGoneError() }),
      'ai.source_gone',
      false,
    ],
    [new AiModelRefusedError('m', 'gone', 400), 'ai.provider_model_not_found', false],
    [new AiModelRefusedError('m', 'moderated', 403), 'ai.generation_failed', false],
    [new AiAnswerLostError(), 'ai.provider_unreachable', true],
    // An earlier model's bad answer was paid for: a second attempt would buy it again.
    [
      new AiTokensSpentError('m', 1, 1, { cause: httpError(503), final: true }),
      'ai.generation_failed',
      false,
    ],
    [new AiTokensSpentError('m', 1, 1, { cause: httpError(503) }), 'ai.generation_failed', true],
    [
      new AiTokensSpentError('m', 1, 1, { cause: httpError(401) }),
      'ai.provider_unauthorized',
      false,
    ],
    // The question could not be embedded (UL-397).
    [new AiEmbedFailedError('InternalServerError', 503), 'ai.provider_unreachable', true],
    [new AiEmbedFailedError('APIConnectionError', undefined), 'ai.provider_unreachable', true],
    [new AiEmbedFailedError('APIError', 408), 'ai.provider_timeout', true],
    [new AiEmbedFailedError('APIConnectionTimeoutError', undefined), 'ai.provider_timeout', true],
    [new AiEmbedFailedError('BadRequestError', 400), 'ai.generation_failed', false],
    [new AiEmbedFailedError('AuthenticationError', 401), 'ai.generation_failed', false],
    [new AiEmbedFailedError('RateLimitError', 429), 'ai.generation_failed', false],
    [new AiEmbedResponseInvalidError('dimension', 'm', 5), 'ai.generation_failed', false],
    [new AiEmbedNotConfiguredError(), 'ai.generation_failed', false],
  ])('%s → %s (retryable: %s)', (error, code, retryable) => {
    expect(classifyAiFailure(error)).toEqual({ code, retryable });
  });
});

describe('asProviderThrottle', () => {
  it('reads the Retry-After of a 429', () => {
    const headers = new Headers({ 'retry-after': '7' });
    expect(asProviderThrottle(APIError.generate(429, {}, 'slow down', headers))).toEqual({
      retryAfterMs: 7000,
    });
    expect(asProviderThrottle(httpError(429))).toEqual({ retryAfterMs: undefined });
  });

  it('is not a spent account or any other failure', () => {
    for (const error of [
      httpError(429, { code: 'insufficient_quota' }),
      httpError(503),
      new APIConnectionError({ message: 'socket hang up' }),
      new Error('bug'),
    ]) {
      expect(asProviderThrottle(error)).toBeNull();
    }
  });
});

describe('isUpstreamThrottle (UL-548)', () => {
  it.each([
    { provider_name: 'Google AI Studio' },
    { provider_code: 'upstream_provider_shared_pool' },
    { raw: 'temporarily rate-limited upstream' },
    { raw: { code: 1 }, provider_name: null },
  ])('is the refusal of the model’s own provider: %j', (metadata) => {
    expect(isUpstreamThrottle(httpError(429, { code: 429, metadata }))).toBe(true);
  });

  it.each([
    ['no body', APIError.generate(429, undefined, 'slow down', new Headers())],
    ['no metadata', httpError(429, { code: 429 })],
    ['a text instead of metadata', httpError(429, { metadata: 'provider_name' })],
    [
      'the limits of our key',
      httpError(429, {
        metadata: { headers: { 'X-RateLimit-Remaining': '0' }, provider_name: null, raw: '' },
      }),
    ],
    [
      'a spent account',
      httpError(429, { code: 'insufficient_quota', metadata: { provider_name: 'x' } }),
    ],
    ['another status', httpError(503, { metadata: { provider_name: 'x' } })],
    ['no provider error', new Error('bug')],
  ])('is not: %s', (_name, error) => {
    expect(isUpstreamThrottle(error)).toBe(false);
  });
});

describe('asModelRefusal (UL-869)', () => {
  const ID = 'vendor/one:free';
  const unknownId = `${ID} is not a valid model ID`;
  const provider_name = 'Upstream';

  it.each([
    ['an id the provider does not know', 400, { message: unknownId, code: 400 }, 'gone'],
    [
      'a flagged text',
      403,
      { metadata: { reasons: ['violence'], flagged_input: 'x', provider_name, model_slug: ID } },
      'moderated',
    ],
    [
      'a content policy',
      403,
      { metadata: { error_type: 'content_policy_violation', provider_name } },
      'moderated',
    ],
    ['a refusal', 403, { metadata: { error_type: 'refusal', provider_name } }, 'moderated'],
  ])('is %s', (_name, status, body, why) => {
    expect(asModelRefusal(httpError(status, body), ID)).toMatchObject({ model: ID, why, status });
  });

  // Each of these would fail on every other model too.
  it.each([
    ['another 400', 400, { message: 'max_tokens is too large', code: 400 }],
    ['a 400 about another id', 400, { message: 'vendor/two is not a valid model ID' }],
    ['a 400 that only quotes the sentence', 400, { message: `Bad input: ${unknownId}` }],
    ['the sentence with another status', 422, { message: unknownId }],
    ['a 403 of our key', 403, { message: 'Forbidden', code: 403 }],
    ['a guardrail', 403, { metadata: { patterns: ['ignore all'] } }],
    ['a guardrail with a type', 403, { metadata: { error_type: 'content_policy_violation' } }],
    ['a spent budget', 403, { metadata: { limit_source: 'key', limit_usd: 1 } }],
    ['a provider without moderation', 403, { metadata: { provider_name, reasons: [] } }],
    ['a provider name that is no text', 403, { metadata: { provider_name: {}, reasons: ['a'] } }],
    ['a text instead of metadata', 403, { metadata: 'provider_name reasons' }],
    ['moderation fields of a 400', 400, { metadata: { provider_name, reasons: ['a'] } }],
  ])('is not %s', (_name, status, body) => {
    expect(asModelRefusal(httpError(status, body), ID)).toBeNull();
  });

  it('is no error without a body, or of another class', () => {
    expect(asModelRefusal(APIError.generate(403, undefined, 'x', new Headers()), ID)).toBeNull();
    expect(asModelRefusal(new Error(unknownId), ID)).toBeNull();
  });
});

describe('classifyModelFailure (UL-548)', () => {
  it.each([
    [new AiModelUnavailableError('m'), 'upstream_throttled'],
    [new AiModelRefusedError('m', 'gone', 400), 'gone'],
    [new AiModelRefusedError('m', 'moderated', 403), 'moderated'],
    [new AiAnswerLostError(), 'unavailable'],
    [httpError(408), 'unavailable'],
    [httpError(500), 'unavailable'],
    [httpError(502), 'unavailable'],
    [httpError(503), 'unavailable'],
    [httpError(504), 'unavailable'],
    [new APIConnectionError({ message: 'socket hang up' }), 'unavailable'],
    [new APIConnectionTimeoutError(), 'timeout'],
    [new AiResponseInvalidError('not_json', 'm', 1, 1), 'bad_answer'],
    [new AiResponseInvalidError('schema', 'm', 1, 1), 'bad_answer'],
    [new AiResponseInvalidError('empty', 'm', 1, 1), 'bad_answer'],
    [new AiResponseInvalidError('truncated', 'm', 1, 1), 'other'],
    [httpError(400), 'other'],
    [httpError(401), 'other'],
    [httpError(402), 'other'],
    [httpError(403), 'other'],
    [httpError(404), 'gone'],
    [new AiTokensSpentError('m', 1, 1, { cause: httpError(502) }), 'unavailable'],
    [httpError(429), 'other'],
    [httpError(503, { code: 'insufficient_quota' }), 'other'],
    [new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 1 }), 'other'],
    [new ProviderGateUnavailableError(), 'other'],
    [new APIUserAbortError(), 'other'],
    [new AiAccessLostError(), 'other'],
    [new AiSourceGoneError(), 'other'],
    [new AiRunLostError(), 'other'],
  ])('%s → %s', (error, failure) => {
    expect(classifyModelFailure(error)).toBe(failure);
  });
});

describe('spentTokens', () => {
  it('keeps the tokens of an answer the schema rejected, and counts none otherwise', () => {
    expect(spentTokens(new AiResponseInvalidError('schema', 'm', 10, 5))).toEqual({
      model: 'm',
      tokensIn: 10,
      tokensOut: 5,
    });
    const late = new AiAfterAnswerError(
      { model: 'm', tokensIn: 10, tokensOut: 5 },
      { cause: new Error('db') },
    );
    expect(spentTokens(late)).toEqual({ model: 'm', tokensIn: 10, tokensOut: 5 });
    // A second run would be billed again.
    expect(classifyAiFailure(late)).toEqual({ code: 'ai.generation_failed', retryable: false });
    const chain = new AiTokensSpentError('m', 10, 5, { cause: httpError(503) });
    expect(spentTokens(chain)).toEqual({ model: 'm', tokensIn: 10, tokensOut: 5 });
    expect(spentTokens(httpError(500))).toEqual({ model: null, tokensIn: 0, tokensOut: 0 });
  });
});

describe('spentTokens of a call that did not say what it cost (UL-386)', () => {
  it.each([
    ['our time limit', new APIConnectionTimeoutError(), true],
    ['a time limit before the call', new AiUnsentTimeoutError(), false],
    ['the same after an earlier answer', wrapped(new AiUnsentTimeoutError()), false],
    [
      'a failure after an answer whose chain had one without usage',
      new AiAfterAnswerError({ model: 'm', tokensIn: 9, tokensOut: 1, unmetered: true }, {}),
      true,
    ],
    ['a cancelled call', new APIUserAbortError(), true],
    ['the same behind an earlier answer', wrapped(new APIUserAbortError()), true],
    ['an answer without usage', new AiResponseInvalidError('not_json', 'm', 0, 0), true],
    ['an answer with usage', new AiResponseInvalidError('not_json', 'm', 3, 0), false],
    ['an earlier answer with usage, then a refusal', wrapped(httpError(503)), false],
    ['a refusal', httpError(500), false],
    ['a lost connection', new APIConnectionError({ message: 'socket hang up' }), false],
    ['an answer lost on the way', new AiAnswerLostError(), true],
    ['a refusal of the model', new AiModelRefusedError('m', 'moderated', 403), false],
    ['a closed gate', new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 }), false],
    ['a prompt we did not send', new AiPromptTooLongError(8_000), false],
    ['a bug', new Error('bug'), false],
  ])('%s: %s', (_name, error, unknown) => {
    expect(isUnmetered(spentTokens(error))).toBe(unknown);
  });
});

function wrapped(cause: Error) {
  return new AiTokensSpentError('m', 1, 1, { cause });
}
