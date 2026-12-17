import { z } from 'zod';
import { PASSWORD_MAX_LENGTH } from './register.js';
import { TwoFactorCodeSchema } from './two-factor.js';

/**
 * Passkeys (WebAuthn, UL-530). A passkey signs in on its own: it is something the person has,
 * and the authenticator's user verification (biometrics or device PIN, required here) is the
 * second factor, so a passkey sign-in never asks for the TOTP code.
 *
 * Ceremony payloads follow the WebAuthn Level 3 JSON forms (`PublicKeyCredentialCreationOptionsJSON`,
 * `RegistrationResponseJSON` and their authentication counterparts), so a browser can hand them to
 * `PublicKeyCredential.parseCreationOptionsFromJSON` / `toJSON()` and the native apps to their
 * platform passkey APIs as they are. Binary fields are base64url without padding.
 */

const Base64UrlSchema = z
  .string()
  .max(16_384)
  .regex(/^[A-Za-z0-9_-]*$/)
  .meta({ description: 'Bytes as base64url without padding.' });

/** Transports stay open strings: browsers add new ones before libraries know them. */
const TransportsSchema = z.array(z.string().min(1).max(32)).max(16);

const CredentialDescriptorSchema = z.object({
  id: Base64UrlSchema,
  type: z.string().meta({ description: "Always 'public-key' today." }),
  transports: TransportsSchema.optional(),
});

const ExtensionsSchema = z.record(z.string(), z.unknown());

export const PASSKEY_NAME_MAX_LENGTH = 64;

/** How many passkeys one account may hold. */
export const PASSKEY_LIMIT = 20;

export const PasskeyCreationOptionsSchema = z
  .object({
    rp: z.object({ id: z.string().optional(), name: z.string() }),
    user: z.object({ id: Base64UrlSchema, name: z.string(), displayName: z.string() }),
    challenge: Base64UrlSchema,
    pubKeyCredParams: z.array(z.object({ alg: z.int(), type: z.literal('public-key') })),
    timeout: z.int().optional(),
    excludeCredentials: z.array(CredentialDescriptorSchema).optional(),
    authenticatorSelection: z
      .object({
        authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
        residentKey: z.enum(['discouraged', 'preferred', 'required']).optional(),
        requireResidentKey: z.boolean().optional(),
        userVerification: z.enum(['discouraged', 'preferred', 'required']).optional(),
      })
      .optional(),
    hints: z.array(z.string()).optional(),
    attestation: z.enum(['direct', 'enterprise', 'indirect', 'none']).optional(),
    extensions: ExtensionsSchema.optional(),
  })
  .meta({ id: 'PasskeyCreationOptions' });

export type PasskeyCreationOptions = z.infer<typeof PasskeyCreationOptionsSchema>;

export const PasskeyRequestOptionsSchema = z
  .object({
    challenge: Base64UrlSchema,
    timeout: z.int().optional(),
    rpId: z.string().optional(),
    allowCredentials: z.array(CredentialDescriptorSchema).optional(),
    userVerification: z.enum(['discouraged', 'preferred', 'required']).optional(),
    hints: z.array(z.string()).optional(),
    extensions: ExtensionsSchema.optional(),
  })
  .meta({ id: 'PasskeyRequestOptions' });

export type PasskeyRequestOptions = z.infer<typeof PasskeyRequestOptionsSchema>;

const AuthenticatorAttachmentSchema = z.enum(['platform', 'cross-platform']);

/** The new credential, as `PublicKeyCredential.toJSON()` gives it after `navigator.credentials.create`. */
export const PasskeyRegistrationCredentialSchema = z.object({
  id: Base64UrlSchema,
  rawId: Base64UrlSchema,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: Base64UrlSchema,
    attestationObject: Base64UrlSchema,
    authenticatorData: Base64UrlSchema.optional(),
    transports: TransportsSchema.optional(),
    publicKeyAlgorithm: z.int().optional(),
    publicKey: Base64UrlSchema.optional(),
  }),
  authenticatorAttachment: AuthenticatorAttachmentSchema.optional(),
  clientExtensionResults: ExtensionsSchema.optional(),
});

export type PasskeyRegistrationCredential = z.infer<typeof PasskeyRegistrationCredentialSchema>;

/** The signed assertion, as `PublicKeyCredential.toJSON()` gives it after `navigator.credentials.get`. */
export const PasskeyAuthenticationCredentialSchema = z.object({
  id: Base64UrlSchema,
  rawId: Base64UrlSchema,
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: Base64UrlSchema,
    authenticatorData: Base64UrlSchema,
    signature: Base64UrlSchema,
    userHandle: Base64UrlSchema.optional(),
  }),
  authenticatorAttachment: AuthenticatorAttachmentSchema.optional(),
  clientExtensionResults: ExtensionsSchema.optional(),
});

export type PasskeyAuthenticationCredential = z.infer<typeof PasskeyAuthenticationCredentialSchema>;

/**
 * Re-authentication before adding or removing a passkey, as for turning two-factor off: the
 * password when the account has one, and the authenticator or recovery code when two-factor is on.
 * An account with neither (GitHub, Google, Apple or email-link only, no 2FA) sends an empty body
 * and must have signed in within the last ten minutes (`auth.recent_sign_in_required`).
 */
export const PasskeyReauthenticationSchema = z.strictObject({
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
  code: TwoFactorCodeSchema.optional(),
});

export type PasskeyReauthentication = z.infer<typeof PasskeyReauthenticationSchema>;

export const PasskeyRegistrationOptionsRequestSchema = PasskeyReauthenticationSchema;

export type PasskeyRegistrationOptionsRequest = z.infer<
  typeof PasskeyRegistrationOptionsRequestSchema
>;

export const PasskeyRegistrationOptionsResponseSchema = z.object({
  options: PasskeyCreationOptionsSchema,
});

export type PasskeyRegistrationOptionsResponse = z.infer<
  typeof PasskeyRegistrationOptionsResponseSchema
>;

export const PasskeyRegisterRequestSchema = z.strictObject({
  credential: PasskeyRegistrationCredentialSchema,
  name: z.string().trim().min(1).max(PASSKEY_NAME_MAX_LENGTH).optional().meta({
    description: 'A label for the list, such as the device. The api names it when absent.',
  }),
});

export type PasskeyRegisterRequest = z.infer<typeof PasskeyRegisterRequestSchema>;

export const PasskeySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    createdAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    backedUp: z.boolean().meta({
      description: 'Synced by a passkey provider (iCloud Keychain, Google Password Manager…).',
    }),
  })
  .meta({ id: 'Passkey' });

export type Passkey = z.infer<typeof PasskeySchema>;

export const PasskeyListResponseSchema = z.object({
  passkeys: z.array(PasskeySchema),
  reauthentication: z
    .object({
      password: z.boolean(),
      code: z.boolean(),
      recentSignIn: z.boolean(),
    })
    .meta({
      description:
        'What adding or removing a passkey asks for: the password, the authenticator or recovery code, or (an account with neither) a sign-in within the last ten minutes, else `auth.recent_sign_in_required`.',
    }),
});

export type PasskeyListResponse = z.infer<typeof PasskeyListResponseSchema>;

export const PasskeyIdParamsSchema = z.object({ id: z.uuid() });

export type PasskeyIdParams = z.infer<typeof PasskeyIdParamsSchema>;

export const PasskeyDeleteRequestSchema = PasskeyReauthenticationSchema;

export type PasskeyDeleteRequest = z.infer<typeof PasskeyDeleteRequestSchema>;

export const PasskeyLoginOptionsResponseSchema = z.object({
  options: PasskeyRequestOptionsSchema,
});

export type PasskeyLoginOptionsResponse = z.infer<typeof PasskeyLoginOptionsResponseSchema>;

export const PasskeyLoginRequestSchema = z.strictObject({
  credential: PasskeyAuthenticationCredentialSchema,
});

export type PasskeyLoginRequest = z.infer<typeof PasskeyLoginRequestSchema>;

/** `429` of the passkey routes. */
export const PasskeyRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.literal('auth.too_many_passkey_requests'),
  message: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type PasskeyRateLimitResponse = z.infer<typeof PasskeyRateLimitResponseSchema>;
