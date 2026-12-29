import { describe, expect, it } from 'vitest';
import { toValidationIssue } from '../validation-issue.js';
import {
  PASSWORD_RESET_TOKEN_PATTERN,
  PasswordResetConfirmRequestSchema,
  PasswordResetConfirmResponseSchema,
  PasswordResetRateLimitResponseSchema,
  PasswordResetRequestResponseSchema,
  PasswordResetRequestSchema,
} from './password-reset.js';
import { PASSWORD_MIN_LENGTH } from './register.js';

const TOKEN = 'A'.repeat(43);

describe('PasswordResetRequestSchema', () => {
  it('accepts a reset request and trims the address', () => {
    expect(PasswordResetRequestSchema.parse({ email: '  ada@example.com  ' })).toEqual({
      email: 'ada@example.com',
    });
    expect(PasswordResetRequestSchema.safeParse({ email: 'not-an-address' }).success).toBe(false);
  });
});

describe('PasswordResetConfirmRequestSchema', () => {
  it('accepts exactly a 43-character base64url token', () => {
    const password = 'correct horse passphrase';
    expect(
      PasswordResetConfirmRequestSchema.safeParse({
        token: TOKEN,
        password,
        confirmPassword: password,
      }).success,
    ).toBe(true);
    for (const token of ['A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`, '']) {
      expect(
        PasswordResetConfirmRequestSchema.safeParse({
          token,
          password,
          confirmPassword: password,
        }).success,
      ).toBe(false);
    }
    expect(PASSWORD_RESET_TOKEN_PATTERN.test(TOKEN)).toBe(true);
  });

  it('counts password length in Unicode code points', () => {
    const password = '🔒'.repeat(PASSWORD_MIN_LENGTH);
    expect(
      PasswordResetConfirmRequestSchema.safeParse({
        token: TOKEN,
        password,
        confirmPassword: password,
      }).success,
    ).toBe(true);
  });

  it('reports mismatch on confirmPassword and a short password on password', () => {
    const result = PasswordResetConfirmRequestSchema.safeParse(
      { token: TOKEN, password: 'short', confirmPassword: 'other' },
      { reportInput: true },
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => toValidationIssue(issue))).toEqual([
        expect.objectContaining({
          path: 'password',
          code: 'auth.password_too_short',
          params: { minimum: PASSWORD_MIN_LENGTH },
        }),
        expect.objectContaining({ path: 'confirmPassword', code: 'auth.passwords_mismatch' }),
      ]);
    }
  });

  it('rejects unknown fields', () => {
    const password = 'correct horse passphrase';
    expect(
      PasswordResetConfirmRequestSchema.safeParse({
        token: TOKEN,
        password,
        confirmPassword: password,
        remember: true,
      }).success,
    ).toBe(false);
  });
});

describe('password reset responses', () => {
  it('describes success and rate-limit responses', () => {
    expect(PasswordResetRequestResponseSchema.parse({ expiresInMinutes: 30 })).toEqual({
      expiresInMinutes: 30,
    });
    expect(PasswordResetConfirmResponseSchema.parse({ status: 'password_reset' })).toEqual({
      status: 'password_reset',
    });
    // UL-918: what still opens the account. An api of before sends none.
    const remaining = { passkeys: 1, linked: ['github'] };
    expect(
      PasswordResetConfirmResponseSchema.parse({ status: 'password_reset', remaining }),
    ).toEqual({ status: 'password_reset', remaining });
    const nothing = { passkeys: 0, linked: [] };
    expect(
      PasswordResetConfirmResponseSchema.parse({ status: 'password_reset', remaining: nothing }),
    ).toEqual({ status: 'password_reset', remaining: nothing });
    for (const passkeys of [-1, 0.5]) {
      expect(
        PasswordResetConfirmResponseSchema.safeParse({
          status: 'password_reset',
          remaining: { passkeys, linked: [] },
        }).success,
      ).toBe(false);
    }
    expect(
      PasswordResetRateLimitResponseSchema.parse({
        statusCode: 429,
        code: 'auth.too_many_password_reset_requests',
        message: 'Too many password reset letters requested',
        retryAfterSeconds: 42,
      }),
    ).toMatchObject({ retryAfterSeconds: 42 });
    expect(
      PasswordResetRateLimitResponseSchema.safeParse({
        statusCode: 429,
        code: 'auth.too_many_password_reset_attempts',
        message: 'Too many password reset attempts',
        retryAfterSeconds: 42,
      }).success,
    ).toBe(true);
  });
});
