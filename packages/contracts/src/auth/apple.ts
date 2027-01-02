import { z } from 'zod';
import { RegistrationConsentSchema } from '../legal.js';
import { EXTERNAL_ID_TOKEN_MAX_LENGTH, EXTERNAL_NONCE_PATTERN } from './external.js';
import { RegistrationInviteTokenSchema } from './registration.js';

/**
 * Sign in with Apple (UL-522) on the shared external-provider flow (external.ts):
 *
 * 1. `POST /api/auth/apple/nonce` → a single-use server nonce. The native apps pass Apple its
 *    SHA-256 (lowercase hex), as Apple recommends; the web (Sign in with Apple JS) may pass it as
 *    is. The api accepts either form in the token's `nonce` claim.
 * 2. `POST /api/auth/apple` with the identity token and the authorization code Apple returned
 *    together. The api verifies the token, signs the person in, and exchanges the code for
 *    Apple's refresh token, which it keeps (encrypted) only to revoke the authorization when the
 *    account is deleted (App Store guideline 5.1.1(v)).
 *
 * Apple sends the person's name only on the first authorization, and only to the client: the
 * client passes it along in `name` so a new account is not named after its relay address.
 */

export const AppleNonceResponseSchema = z.object({
  nonce: z.string().regex(EXTERNAL_NONCE_PATTERN).meta({
    description:
      'Single-use, valid for ten minutes. Pass Apple its SHA-256 as lowercase hex (native) or the value itself (web).',
  }),
  webClientId: z.string().min(1).nullable().meta({
    description:
      'The Services ID the web initializes Sign in with Apple JS with (public); null when only the iOS app is configured.',
  }),
  webRedirectUri: z.string().min(1).nullable().meta({
    description:
      'The return URL registered for the Services ID, which Sign in with Apple JS requires even in a popup; null with no web client.',
  }),
});

export type AppleNonceResponse = z.infer<typeof AppleNonceResponseSchema>;

/** Apple's authorization code: short, single-use, valid for five minutes. */
export const APPLE_AUTHORIZATION_CODE_PATTERN = /^[A-Za-z0-9._-]{1,512}$/;

const NamePart = z.string().trim().min(1).max(100);

export const AppleSignInRequestSchema = z.strictObject({
  identityToken: z.string().min(1).max(EXTERNAL_ID_TOKEN_MAX_LENGTH).meta({
    description: 'The identity token (a JWT) Apple returned for the nonce of the nonce route.',
    writeOnly: true,
  }),
  authorizationCode: z.string().regex(APPLE_AUTHORIZATION_CODE_PATTERN).meta({
    description: 'The authorization code Apple returned with the identity token.',
    writeOnly: true,
  }),
  name: z
    .strictObject({
      givenName: NamePart.optional(),
      familyName: NamePart.optional(),
    })
    .optional()
    .meta({
      description:
        'The name Apple shared on the first authorization (it never sends it again); names a new account only.',
    }),
  consent: RegistrationConsentSchema.optional(),
  inviteToken: RegistrationInviteTokenSchema.optional(),
});

export type AppleSignInRequest = z.infer<typeof AppleSignInRequestSchema>;

/**
 * Sign in with Apple on Android (UL-525). Apple has no Android SDK: the app opens Apple's web
 * authorization in a Custom Tab. With the name and email scopes Apple answers only by `form_post`
 * to an https return URL of the Services ID, never to an app scheme, so the api receives the
 * answer on `POST /api/auth/apple/android-callback`, keeps it under a one-time exchange code and
 * sends the browser to the app's deep link with that code. The app spends the code with its PKCE
 * verifier on `POST /api/auth/apple/android/complete`: an app that intercepts the deep link has no
 * verifier, and neither the identity token nor a session ever appears in a URL.
 */
const PkceChallenge = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({ description: 'base64url(SHA-256(code_verifier)) without padding (PKCE S256).' });

export const AppleAndroidStartRequestSchema = z.strictObject({
  codeChallenge: PkceChallenge,
  consent: RegistrationConsentSchema.optional(),
  inviteToken: RegistrationInviteTokenSchema.optional(),
});

export type AppleAndroidStartRequest = z.infer<typeof AppleAndroidStartRequestSchema>;

export const AppleAndroidStartResponseSchema = z.object({
  authorizeUrl: z.url().meta({ description: 'Open in a Custom Tab.' }),
  state: z.string().min(1).meta({
    description: 'Comes back in the deep link; the app refuses a deep link with another state.',
  }),
});

export type AppleAndroidStartResponse = z.infer<typeof AppleAndroidStartResponseSchema>;

export const AppleAndroidCompleteRequestSchema = z.strictObject({
  code: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .meta({ description: 'The one-time code from the deep link.', writeOnly: true }),
  codeVerifier: z
    .string()
    .regex(/^[A-Za-z0-9._~-]{43,128}$/)
    .meta({ description: 'The PKCE verifier of the start request (RFC 7636).', writeOnly: true }),
});

export type AppleAndroidCompleteRequest = z.infer<typeof AppleAndroidCompleteRequestSchema>;

/** What Apple posts to the return URL (`response_mode=form_post`); fields Apple adds are kept. */
export const AppleFormPostSchema = z.looseObject({
  state: z.string().max(256).optional(),
  code: z.string().max(1024).optional(),
  id_token: z.string().max(EXTERNAL_ID_TOKEN_MAX_LENGTH).optional(),
  /** JSON, on the first authorization only: `{"name":{"firstName","lastName"},"email"}`. */
  user: z.string().max(4096).optional(),
  error: z.string().max(256).optional(),
});

export type AppleFormPost = z.infer<typeof AppleFormPostSchema>;
