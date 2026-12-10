import { describe, expect, it } from 'vitest';
import { AppleNonceResponseSchema, AppleSignInRequestSchema } from './apple.js';

const valid = { identityToken: 'a.b.c', authorizationCode: 'c0de.1-x_y' };

describe('Sign in with Apple (UL-522)', () => {
  it('takes the identity token, the authorization code and an optional name', () => {
    expect(AppleSignInRequestSchema.safeParse(valid).success).toBe(true);
    expect(
      AppleSignInRequestSchema.safeParse({
        ...valid,
        name: { givenName: 'Ada', familyName: 'Lovelace' },
      }).success,
    ).toBe(true);
    expect(AppleSignInRequestSchema.safeParse({ ...valid, name: {} }).success).toBe(true);
  });

  it('refuses a missing code, an odd code, unknown fields and empty name parts', () => {
    expect(AppleSignInRequestSchema.safeParse({ identityToken: 'a.b.c' }).success).toBe(false);
    expect(
      AppleSignInRequestSchema.safeParse({ ...valid, authorizationCode: 'has space' }).success,
    ).toBe(false);
    expect(AppleSignInRequestSchema.safeParse({ ...valid, email: 'x@y.z' }).success).toBe(false);
    expect(AppleSignInRequestSchema.safeParse({ ...valid, name: { givenName: ' ' } }).success).toBe(
      false,
    );
    expect(
      AppleSignInRequestSchema.safeParse({ ...valid, name: { middleName: 'x' } }).success,
    ).toBe(false);
  });

  it('answers the nonce with the web client and its return URL', () => {
    expect(
      AppleNonceResponseSchema.safeParse({
        nonce: 'n'.repeat(43),
        webClientId: 'app.planktonic.web',
        webRedirectUri: 'https://planktonic.app/auth/apple',
      }).success,
    ).toBe(true);
    expect(
      AppleNonceResponseSchema.safeParse({
        nonce: 'n'.repeat(43),
        webClientId: null,
        webRedirectUri: null,
      }).success,
    ).toBe(true);
    expect(
      AppleNonceResponseSchema.safeParse({ nonce: 'n'.repeat(43), webClientId: null }).success,
    ).toBe(false);
  });
});
