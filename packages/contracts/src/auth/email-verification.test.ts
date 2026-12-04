import { describe, expect, it } from 'vitest';
import {
  EmailVerificationConfirmRequestSchema,
  EmailVerificationConfirmResponseSchema,
  EmailVerificationRateLimitResponseSchema,
  EmailVerificationResendResponseSchema,
} from '../index.js';

const token = 'A'.repeat(42) + '_';

describe('EmailVerificationConfirmRequestSchema', () => {
  it('accepts a link token', () => {
    expect(EmailVerificationConfirmRequestSchema.parse({ token })).toEqual({ token });
  });

  it.each([[{ token: 'short' }], [{ token: `${token}=` }], [{ token, extra: 1 }], [{}]])(
    'rejects %j',
    (body) => {
      expect(EmailVerificationConfirmRequestSchema.safeParse(body).success).toBe(false);
    },
  );
});

it('describes the confirmed answer', () => {
  expect(EmailVerificationConfirmResponseSchema.parse({ status: 'confirmed' }).status).toBe(
    'confirmed',
  );
});

it('describes the resend answer with the pause', () => {
  expect(EmailVerificationResendResponseSchema.parse({ resendAfterSeconds: 60 })).toEqual({
    resendAfterSeconds: 60,
  });
});

it('describes the resend limit with a wait', () => {
  expect(
    EmailVerificationRateLimitResponseSchema.parse({
      statusCode: 429,
      code: 'auth.too_many_email_verification_requests',
      message: 'Too many confirmation letters requested',
      retryAfterSeconds: 30,
    }).retryAfterSeconds,
  ).toBe(30);
});
