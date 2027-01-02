import { z } from 'zod';

/**
 * The versions of the legal texts a new account can have accepted, newest first. They are
 * constants and not a setting: a version belongs to a text in the code. A new text adds its
 * version at the front, and the web shows that version next to the text.
 *
 * The older ones stay. A page opened before the change, or an installed app, still shows the older
 * text and sends its version: the server stores the version the person really saw. Remove one only
 * when a person who saw that text must no longer be able to register with it.
 */
export const TERMS_VERSIONS = ['1.1'] as const;
export const PRIVACY_POLICY_VERSIONS = ['2027-01-02'] as const;

/** The version of the text shown now. */
export const TERMS_VERSION = TERMS_VERSIONS[0];
export const PRIVACY_POLICY_VERSION = PRIVACY_POLICY_VERSIONS[0];

/**
 * The consent a person gave before an account was created (UL-759). Optional in every request:
 * installed apps do not send it yet, and their accounts have no stored consent. The server stores
 * it only together with an account this very request creates. There is no field for the time: the
 * server's clock sets it.
 */
export const RegistrationConsentSchema = z
  .object({
    privacyPolicyVersion: z.enum(PRIVACY_POLICY_VERSIONS).meta({
      description: 'The version of the privacy policy that was shown.',
    }),
    termsVersion: z.enum(TERMS_VERSIONS).meta({
      description: 'The version of the terms of use that was shown.',
    }),
  })
  .meta({
    description:
      'What the person accepted before registering: the versions of the texts that were really on the screen. Leave it out when the person was not asked. Stored only when the request creates an account.',
  });

export type RegistrationConsent = z.infer<typeof RegistrationConsentSchema>;
