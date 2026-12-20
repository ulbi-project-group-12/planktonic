import type { PasswordResetCopy } from '../password-reset.copy.js';

/** The password reset letter in English; `product` is the display name. */
export const passwordResetEn = (product: string): PasswordResetCopy => ({
  subject: `Reset your ${product} password`,
  intro: `Someone asked to reset the password of your ${product} account.`,
  button: 'Reset password',
  expiry: (minutes) =>
    `The link works once and expires in ${String(minutes)} minutes. ` +
    'Requesting a new letter cancels this one.',
  ignore: 'If it was not you, ignore this letter: your password does not change without the link.',
  manual: 'If the button does not work, copy this address into your browser:',
});
