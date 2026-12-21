import { describe, expect, it } from 'vitest';
import {
  NativeTokenPairSchema,
  REFRESH_TOKEN_MAX_LENGTH,
  RefreshResponseSchema,
  RefreshUnauthorizedResponseSchema,
  RefreshUnavailableResponseSchema,
  TokenPairSchema,
} from './refresh.js';

describe('refresh contract', () => {
  it('accepts an access token response', () => {
    expect(RefreshResponseSchema.parse({ accessToken: 'a.b.c' })).toEqual({
      accessToken: 'a.b.c',
    });
  });

  it('rejects an empty access token', () => {
    expect(RefreshResponseSchema.safeParse({ accessToken: '' }).success).toBe(false);
  });

  it('accepts the expected 401 shape', () => {
    expect(
      RefreshUnauthorizedResponseSchema.parse({
        statusCode: 401,
        code: 'auth.unauthorized',
        message: 'Unauthorized',
        error: 'Unauthorized',
      }),
    ).toBeDefined();
  });

  it('rejects a 401 with a different message', () => {
    expect(
      RefreshUnauthorizedResponseSchema.safeParse({
        statusCode: 401,
        code: 'auth.unauthorized',
        message: 'Session expired',
        error: 'Unauthorized',
      }).success,
    ).toBe(false);
  });

  it('accepts the expected 503 shape', () => {
    expect(
      RefreshUnavailableResponseSchema.parse({
        statusCode: 503,
        code: 'service.unavailable',
        message: 'Refresh is unavailable',
        error: 'Service Unavailable',
      }),
    ).toBeDefined();
  });
});

describe('TokenPairSchema', () => {
  it('accepts a full sign-in answer', () => {
    const pair = { accessToken: 'a.b.c', refreshToken: 'r'.repeat(300), next: '/invite/abc' };
    expect(TokenPairSchema.parse(pair)).toEqual(pair);
  });

  it('accepts a web answer without refreshToken and next', () => {
    expect(TokenPairSchema.parse({ accessToken: 'a.b.c' })).toEqual({ accessToken: 'a.b.c' });
  });

  it('rejects an answer without an access token', () => {
    expect(TokenPairSchema.safeParse({ refreshToken: 'r' }).success).toBe(false);
  });

  it('rejects an empty access token', () => {
    expect(TokenPairSchema.safeParse({ accessToken: '' }).success).toBe(false);
  });

  it('rejects an empty refresh token', () => {
    expect(TokenPairSchema.safeParse({ accessToken: 'a.b.c', refreshToken: '' }).success).toBe(
      false,
    );
  });

  it('accepts a refresh token of exactly the length limit', () => {
    const pair = { accessToken: 'a.b.c', refreshToken: 'r'.repeat(REFRESH_TOKEN_MAX_LENGTH) };
    expect(TokenPairSchema.parse(pair)).toEqual(pair);
  });

  it('rejects a refresh token over the length limit', () => {
    expect(
      TokenPairSchema.safeParse({
        accessToken: 'a.b.c',
        refreshToken: 'r'.repeat(REFRESH_TOKEN_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('rejects a non-string next', () => {
    expect(TokenPairSchema.safeParse({ accessToken: 'a.b.c', next: 42 }).success).toBe(false);
  });
});

describe('NativeTokenPairSchema', () => {
  it('accepts both tokens', () => {
    const pair = { accessToken: 'a.b.c', refreshToken: 'r.s.t' };
    expect(NativeTokenPairSchema.parse(pair)).toEqual(pair);
  });

  it('rejects an empty access token', () => {
    expect(
      NativeTokenPairSchema.safeParse({ accessToken: '', refreshToken: 'r.s.t' }).success,
    ).toBe(false);
  });

  it('rejects an answer without refreshToken', () => {
    expect(NativeTokenPairSchema.safeParse({ accessToken: 'a.b.c' }).success).toBe(false);
  });

  it('rejects an empty refresh token', () => {
    expect(
      NativeTokenPairSchema.safeParse({ accessToken: 'a.b.c', refreshToken: '' }).success,
    ).toBe(false);
  });
});
