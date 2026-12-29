import { describe, expect, it } from 'vitest';
import { AI_REQUEST_ERROR_CODES, errorMessage } from '@app/contracts';
import { AI_ERROR_RETRYABLE, isRetryable } from './retryable';

const failed = (code: (typeof AI_REQUEST_ERROR_CODES)[number]) => ({
  status: 'ERROR' as const,
  error: { code, message: errorMessage(code) },
});

describe('isRetryable', () => {
  it('sorts every error code of the contract into retryable or not', () => {
    expect(Object.keys(AI_ERROR_RETRYABLE).sort()).toEqual([...AI_REQUEST_ERROR_CODES].sort());
    expect(AI_REQUEST_ERROR_CODES.filter((code) => isRetryable(failed(code)))).toEqual([
      'ai.queue_timeout',
      'ai.generation_failed',
      'ai.provider_unreachable',
      'ai.provider_timeout',
    ]);
  });

  it('retries only a failed request, and no code it does not know', () => {
    expect(isRetryable(undefined)).toBe(false);
    expect(isRetryable({ status: 'DONE', error: null })).toBe(false);
    expect(isRetryable({ status: 'CANCELLED', error: null })).toBe(false);
    expect(isRetryable({ status: 'ERROR', error: null })).toBe(true);
    expect(isRetryable(failed('ai.newer' as 'ai.disabled'))).toBe(false);
  });
});
