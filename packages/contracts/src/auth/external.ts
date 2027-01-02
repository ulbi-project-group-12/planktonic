import { z } from 'zod';
import { HttpErrorResponse } from '../errors.js';
import { RegistrationConsentSchema } from '../legal.js';
import { REGISTRATION_REFUSAL_CODES, RegistrationInviteTokenSchema } from './registration.js';

/**
 * Sign-in with an external identity provider that hands the client a signed ID token: Google
 * (UL-526), later Apple (UL-522). The flow is the same for the web and the native apps:
 *
 * 1. `POST /api/auth/<provider>/nonce` → a single-use server nonce.
 * 2. The client signs in with the provider SDK passing that nonce (Google Identity Services
 *    `nonce`, GoogleSignIn on iOS, `GetGoogleIdOption.setNonce` on Android); the ID token
 *    carries it back in its `nonce` claim.
 * 3. `POST /api/auth/<provider>` with the ID token → the ordinary sign-in answer: an access token
 *    (plus the refresh token in the body for `X-Client: ios|android`, the cookie for the web), or
 *    the `auth.two_factor_required` challenge when the account has two-factor authentication.
 *
 * The nonce is spent by the sign-in whatever its outcome: a replayed or intercepted token is
 * refused because its nonce is gone.
 */

/** The server nonce: 32 random bytes as unpadded base64url. */
export const EXTERNAL_NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Longest ID token the api reads; Google's are about 1–1.5 KB. */
export const EXTERNAL_ID_TOKEN_MAX_LENGTH = 8192;

export const ExternalNonceResponseSchema = z.object({
  nonce: z.string().regex(EXTERNAL_NONCE_PATTERN).meta({
    description: 'Pass to the provider SDK as the sign-in nonce; valid once, for ten minutes.',
  }),
  webClientId: z.string().min(1).nullable().meta({
    description:
      'The OAuth client id the web initializes the provider SDK with (public); null when sign-in is configured for the native apps only. The apps use their own built-in ids.',
  }),
});

export type ExternalNonceResponse = z.infer<typeof ExternalNonceResponseSchema>;

export const ExternalIdTokenSignInRequestSchema = z.strictObject({
  idToken: z.string().min(1).max(EXTERNAL_ID_TOKEN_MAX_LENGTH).meta({
    description: 'The provider ID token (a JWT) obtained with the nonce of the nonce route.',
    writeOnly: true,
  }),
  consent: RegistrationConsentSchema.optional(),
  inviteToken: RegistrationInviteTokenSchema.optional(),
});

export type ExternalIdTokenSignInRequest = z.infer<typeof ExternalIdTokenSignInRequestSchema>;

/** The identity outcomes that refuse an external sign-in. */
export const EXTERNAL_SIGNIN_REFUSAL_CODES = [
  'auth.external_no_verified_email',
  'auth.external_email_unverified',
  'auth.external_email_ambiguous',
  'auth.external_unlinked',
  'auth.external_account_taken',
  'auth.account_blocked',
  ...REGISTRATION_REFUSAL_CODES,
] as const;

/** `403`: the provider proved the identity, but it cannot sign in here. */
export const ExternalSigninRefusedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(403),
  code: z.enum(EXTERNAL_SIGNIN_REFUSAL_CODES),
});

export type ExternalSigninRefusedResponse = z.infer<typeof ExternalSigninRefusedResponseSchema>;

/** `401`: the token's signature, issuer, audience, expiry or nonce did not check out. */
export const ExternalTokenInvalidResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(401),
  code: z.literal('auth.external_token_invalid'),
});

export type ExternalTokenInvalidResponse = z.infer<typeof ExternalTokenInvalidResponseSchema>;

/** `429` of the nonce and sign-in routes. */
export const ExternalRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.literal('auth.too_many_external_requests'),
  message: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type ExternalRateLimitResponse = z.infer<typeof ExternalRateLimitResponseSchema>;
