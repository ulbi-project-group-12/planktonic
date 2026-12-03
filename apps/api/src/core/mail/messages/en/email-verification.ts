import type { EmailVerificationCopy } from '../email-verification.copy.js';

/** The confirmation letter in English; `product` is the display name. */
export const emailVerificationEn = (product: string): EmailVerificationCopy => ({
  subject: `Confirm your email for ${product}`,
  intro: `An account with ${product} was just registered with this email address. Confirm the address to start working.`,
  button: 'Confirm email',
  expiry: (hours) =>
    `The link works once and expires in ${String(hours)} hours. ` +
    'Requesting a new letter cancels this one.',
  ignore:
    'If you did not register, ignore this letter: without the confirmation the account stays locked.',
  manual: 'If the button does not work, copy this address into your browser:',
});
