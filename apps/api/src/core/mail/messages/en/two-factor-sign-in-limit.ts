import type { TwoFactorSignInLimitCopy } from '../two-factor-sign-in-limit.copy.js';

/** The letter about the spent limit of sign-in codes in English; `product` is the display name. */
export const twoFactorSignInLimitEn = (product: string): TwoFactorSignInLimitCopy => ({
  subject: `Too many wrong sign-in codes on ${product}`,
  intro:
    `Someone passed the first step of signing in to your ${product} account (the password, a ` +
    'sign-in link or a linked account) and then entered too many wrong authenticator codes.',
  when: (when) => `When: ${when}`,
  effect:
    'The daily limit is spent: for up to 24 hours, signing in with a code from the authenticator ' +
    'app is refused, even when the code is right. Recovery codes still work, and devices that ' +
    'are already signed in stay signed in.',
  notYou:
    'If it was not you, someone else may be able to pass the first step. Change the password with ' +
    '“Forgot password?” on the sign-in page, end the sessions you do not recognise under ' +
    'Settings → Devices, and check Settings → Linked accounts and the security of your mailbox.',
  button: 'Open security settings',
  manual: 'If the button does not work, copy this address into your browser:',
});
