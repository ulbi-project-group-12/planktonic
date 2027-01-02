import { describe, expect, it } from 'vitest';
import { ApiError } from '@/shared/api';
import { aiQuotaExhaustedMock } from '@/shared/api-mocks';
import { quotaReset } from './quota-reset';

describe('quotaReset', () => {
  const body = aiQuotaExhaustedMock();

  it('reads the time of a 429 with a day limit', () => {
    expect(quotaReset(new ApiError(429, body))).toEqual({
      limit: 'quota',
      at: new Date(body.resetAt),
    });
  });

  it('reads nothing from another status, another code or no answer', () => {
    expect(quotaReset(new ApiError(503, body))).toBeNull();
    expect(quotaReset(new ApiError(429, { ...body, code: 'request.rate_limited' }))).toBeNull();
    expect(quotaReset(new ApiError(429, { ...body, code: 'constructor' }))).toBeNull();
    expect(quotaReset(new Error('offline'))).toBeNull();
  });
});
