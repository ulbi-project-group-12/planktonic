import { describe, expect, it } from 'vitest';
import {
  AppleAndroidStartRequestSchema,
  AppleSignInRequestSchema,
  ExternalIdTokenSignInRequestSchema,
  GithubNativeSignInStartRequestSchema,
  GithubNativeStartRequestSchema,
  PRIVACY_POLICY_VERSION,
  PRIVACY_POLICY_VERSIONS,
  RegisterRequestSchema,
  RegistrationConsentSchema,
  TERMS_VERSION,
  TERMS_VERSIONS,
} from './index.js';

const consent = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };
const challenge = 'c'.repeat(43);
const github = { codeChallenge: challenge, codeChallengeMethod: 'S256' };

describe('RegistrationConsentSchema (UL-759)', () => {
  it('keeps every known version as it was sent, the older ones too', () => {
    for (const privacyPolicyVersion of PRIVACY_POLICY_VERSIONS) {
      for (const termsVersion of TERMS_VERSIONS) {
        const sent = { privacyPolicyVersion, termsVersion };
        expect(RegistrationConsentSchema.parse(sent)).toEqual(sent);
      }
    }
  });

  it.each([
    { ...consent, termsVersion: '0.9' },
    { ...consent, privacyPolicyVersion: '' },
    { termsVersion: TERMS_VERSION },
    { privacyPolicyVersion: PRIVACY_POLICY_VERSION },
    {},
    true,
  ])('refuses an unknown or incomplete consent: %j', (value) => {
    expect(RegistrationConsentSchema.safeParse(value).success).toBe(false);
  });
});

describe('the requests that can create an account', () => {
  const password = 'example-passphrase';
  it.each([
    [
      'email',
      RegisterRequestSchema,
      { name: 'Ada', email: 'ada@example.com', password, confirmPassword: password },
    ],
    ['Google', ExternalIdTokenSignInRequestSchema, { idToken: 'a.b.c' }],
    ['Apple', AppleSignInRequestSchema, { identityToken: 'a.b.c', authorizationCode: 'c' }],
    ['Apple on Android', AppleAndroidStartRequestSchema, { codeChallenge: challenge }],
    ['GitHub in an app', GithubNativeSignInStartRequestSchema, github],
  ])(
    '%s takes a consent, works without it and refuses an unknown version',
    (_name, schema, body) => {
      expect(schema.parse({ ...body, consent })).toEqual({ ...body, consent });
      expect(schema.parse(body)).toEqual(body);
      const unknown = schema.safeParse({ ...body, consent: { ...consent, termsVersion: '0.9' } });
      expect(unknown.error?.issues.map(({ path }) => path)).toEqual([['consent', 'termsVersion']]);
    },
  );

  it('linking GitHub to an existing account takes no consent', () => {
    expect(GithubNativeStartRequestSchema.safeParse(github).success).toBe(true);
    expect(GithubNativeStartRequestSchema.safeParse({ ...github, consent }).success).toBe(false);
  });
});
