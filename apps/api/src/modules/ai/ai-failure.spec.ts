// UL-384: what a failed generation stores, and whether the job's second attempt may run.
import { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai';
import { describe, expect, it } from 'vitest';
import { AiAfterAnswerError, AiResponseInvalidError } from './ai-errors.js';
import { asProviderThrottle, classifyAiFailure, spentTokens } from './ai-failure.js';
import { ProviderGateUnavailableError } from './provider-gate.js';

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
    [new APIConnectionError({ message: 'socket hang up' }), 'ai.provider_unreachable', true],
    [new AiResponseInvalidError('not_json', 'm', 10, 5), 'ai.generation_failed', false],
    [new ProviderGateUnavailableError(), 'ai.generation_failed', true],
    [new Error('bug'), 'ai.generation_failed', false],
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

describe('spentTokens', () => {
  it('keeps the tokens of an answer the schema rejected, and counts none otherwise', () => {
    expect(spentTokens(new AiResponseInvalidError('schema', 'm', 10, 5))).toEqual({
      model: 'm',
      tokensIn: 10,
      tokensOut: 5,
    });
    const late = new AiAfterAnswerError('m', 10, 5, { cause: new Error('db') });
    expect(spentTokens(late)).toEqual({ model: 'm', tokensIn: 10, tokensOut: 5 });
    // A second run would be billed again.
    expect(classifyAiFailure(late)).toEqual({ code: 'ai.generation_failed', retryable: false });
    expect(spentTokens(httpError(500))).toEqual({ model: null, tokensIn: 0, tokensOut: 0 });
  });
});
