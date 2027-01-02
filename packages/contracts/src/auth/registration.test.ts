import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../errors.js';
import { AppleAndroidStartRequestSchema, AppleSignInRequestSchema } from './apple.js';
import { EXTERNAL_SIGNIN_REFUSAL_CODES, ExternalIdTokenSignInRequestSchema } from './external.js';
import {
  GITHUB_NATIVE_REFUSAL_CODES,
  GITHUB_OAUTH_ERROR_CODES,
  GithubNativeSignInStartRequestSchema,
  GithubNativeStartRequestSchema,
} from './github.js';
import { RegisterRequestSchema } from './register.js';
import { REGISTRATION_REFUSAL_CODES, SignInOptionsResponseSchema } from './registration.js';

const codeChallenge = 'c'.repeat(43);
const password = 'example-passphrase';

describe('the registration settings in the contract (UL-962)', () => {
  it('every way to register can refuse with each code', () => {
    for (const code of REGISTRATION_REFUSAL_CODES) {
      expect(ERROR_CODES).toContain(code);
      expect(EXTERNAL_SIGNIN_REFUSAL_CODES).toContain(code);
      expect(GITHUB_NATIVE_REFUSAL_CODES).toContain(code);
      expect(GITHUB_OAUTH_ERROR_CODES).toContain(code);
    }
  });

  it.each([
    [
      'the form',
      RegisterRequestSchema,
      { name: 'Ada', email: 'ada@example.com', password, confirmPassword: password },
    ],
    ['Google', ExternalIdTokenSignInRequestSchema, { idToken: 't' }],
    ['Apple', AppleSignInRequestSchema, { identityToken: 't', authorizationCode: 'c' }],
    ['Apple on Android', AppleAndroidStartRequestSchema, { codeChallenge }],
    [
      'GitHub in an app',
      GithubNativeSignInStartRequestSchema,
      { codeChallenge, codeChallengeMethod: 'S256' },
    ],
  ])('%s takes an optional invitation token of a bounded length', (_name, schema, body) => {
    const accepts = (extra: object) => schema.safeParse({ ...body, ...extra }).success;
    expect(accepts({})).toBe(true);
    expect(accepts({ inviteToken: 'a'.repeat(256) })).toBe(true);
    expect(accepts({ inviteToken: '' })).toBe(false);
    expect(accepts({ inviteToken: 'a'.repeat(257) })).toBe(false);
  });

  it('linking GitHub creates no account and takes no token', () => {
    const body = { codeChallenge, codeChallengeMethod: 'S256', inviteToken: 't' };
    expect(GithubNativeStartRequestSchema.safeParse(body).success).toBe(false);
  });

  it('a client reads the options of a newer server', () => {
    const newer = { registration: 'closed', methods: { password: true } };
    expect(SignInOptionsResponseSchema.parse(newer)).toEqual({ registration: 'closed' });
    expect(SignInOptionsResponseSchema.safeParse({ registration: 'maybe' }).success).toBe(false);
  });
});
