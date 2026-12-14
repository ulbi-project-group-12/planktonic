import { describe, expect, it } from 'vitest';
import {
  TwoFactorRecoveryCancelRequestSchema,
  TwoFactorRecoveryCancelResponseSchema,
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
});
