import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_SIGNIN_REFUSAL_CODES,
  ExternalIdTokenSignInRequestSchema,
  ExternalNonceResponseSchema,
  ExternalSigninRefusedResponseSchema,
} from './external.js';
import { ERROR_CODES } from '../errors.js';

describe('external ID-token sign-in (UL-526)', () => {
  it('takes only the ID token', () => {
    expect(ExternalIdTokenSignInRequestSchema.safeParse({ idToken: 'a.b.c' }).success).toBe(true);
    expect(ExternalIdTokenSignInRequestSchema.safeParse({ idToken: '' }).success).toBe(false);
    expect(
      ExternalIdTokenSignInRequestSchema.safeParse({ idToken: 'a.b.c', email: 'x@y.z' }).success,
    ).toBe(false);
  });

  it('answers a 43-character nonce', () => {
    expect(
      ExternalNonceResponseSchema.safeParse({ nonce: 'n'.repeat(43), webClientId: null }).success,
    ).toBe(true);
    expect(
      ExternalNonceResponseSchema.safeParse({ nonce: 'n'.repeat(42), webClientId: 'w' }).success,
    ).toBe(false);
  });

  it('refuses only with catalogued codes', () => {
    for (const code of EXTERNAL_SIGNIN_REFUSAL_CODES) {
      expect(ERROR_CODES).toContain(code);
      expect(
        ExternalSigninRefusedResponseSchema.safeParse({
          statusCode: 403,
          code,
          message: 'x',
          error: 'Forbidden',
        }).success,
      ).toBe(true);
    }
  });
});
