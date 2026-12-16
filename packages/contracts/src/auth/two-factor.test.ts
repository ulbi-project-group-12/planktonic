import { describe, expect, it } from 'vitest';
import {
  TwoFactorRecoveryCancelRequestSchema,
  TwoFactorRecoveryCancelResponseSchema,
  TwoFactorRecoveryRateLimitResponseSchema,
  TwoFactorRecoveryRequestResponseSchema,
  TwoFactorRecoveryRequestSchema,
} from './two-factor.js';

describe('two-factor recovery contracts', () => {
  it('takes a sign-in challenge ticket and a cancellation token as opaque strings', () => {
    expect(TwoFactorRecoveryRequestSchema.safeParse({ ticket: 'a'.repeat(32) }).success).toBe(true);
    expect(TwoFactorRecoveryCancelRequestSchema.safeParse({ token: 'b'.repeat(32) }).success).toBe(
      true,
    );
    expect(TwoFactorRecoveryRequestSchema.safeParse({ ticket: 'short' }).success).toBe(false);
    expect(TwoFactorRecoveryCancelRequestSchema.safeParse({ token: 'short' }).success).toBe(false);
  });

  it('names every outcome a cancellation link can produce without throwing', () => {
    for (const outcome of ['cancelled', 'already_cancelled', 'superseded']) {
      expect(TwoFactorRecoveryCancelResponseSchema.safeParse({ outcome }).success).toBe(true);
    }
    expect(TwoFactorRecoveryCancelResponseSchema.safeParse({ outcome: 'unknown' }).success).toBe(
      false,
    );
  });

  it('requires an ISO datetime for executeAt in the recovery request response', () => {
    expect(
      TwoFactorRecoveryRequestResponseSchema.safeParse({
        executeAt: '2026-12-15T12:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      TwoFactorRecoveryRequestResponseSchema.safeParse({ executeAt: '2026-12-15' }).success,
    ).toBe(false);
    expect(
      TwoFactorRecoveryRequestResponseSchema.safeParse({ executeAt: 'not-a-date' }).success,
    ).toBe(false);
    expect(TwoFactorRecoveryRequestResponseSchema.safeParse({}).success).toBe(false);
  });

  it('validates the 429 recovery rate-limit response and positive integer retryAfterSeconds', () => {
    const valid = {
      statusCode: 429 as const,
      code: 'auth.too_many_two_factor_recovery_requests' as const,
      message: 'Too many recovery requests',
      error: 'Too Many Requests',
      retryAfterSeconds: 1,
    };
    expect(TwoFactorRecoveryRateLimitResponseSchema.safeParse(valid).success).toBe(true);
    expect(
      TwoFactorRecoveryRateLimitResponseSchema.safeParse({ ...valid, retryAfterSeconds: 0 })
        .success,
    ).toBe(false);
    expect(
      TwoFactorRecoveryRateLimitResponseSchema.safeParse({ ...valid, retryAfterSeconds: -1 })
        .success,
    ).toBe(false);
    expect(
      TwoFactorRecoveryRateLimitResponseSchema.safeParse({ ...valid, retryAfterSeconds: 1.5 })
        .success,
    ).toBe(false);
    expect(
      TwoFactorRecoveryRateLimitResponseSchema.safeParse({
        ...valid,
        code: 'auth.too_many_two_factor_attempts',
      }).success,
    ).toBe(false);
  });
});
