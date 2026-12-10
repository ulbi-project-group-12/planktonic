import { z } from 'zod';
import { EXTERNAL_ID_TOKEN_MAX_LENGTH, EXTERNAL_NONCE_PATTERN } from './external.js';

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
});

export type AppleSignInRequest = z.infer<typeof AppleSignInRequestSchema>;
