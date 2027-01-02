import { PRIVACY_POLICY_VERSION, type RegistrationConsent, TERMS_VERSION } from '@app/contracts';

/**
 * The versions of the two texts this build shows, as a registration sends them (UL-759). Send it
 * only from a place that asked the person to accept both.
 */
export const SHOWN_TEXTS: RegistrationConsent = {
  privacyPolicyVersion: PRIVACY_POLICY_VERSION,
  termsVersion: TERMS_VERSION,
};
