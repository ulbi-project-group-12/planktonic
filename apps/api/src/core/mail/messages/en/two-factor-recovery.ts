import type { TwoFactorRecoveryCopy } from '../two-factor-recovery.copy.js';

/** The two-factor recovery letters in English; `product` is the display name. */
export const twoFactorRecoveryEn = (product: string): TwoFactorRecoveryCopy => ({
  subject: {
    started: `Two-factor recovery requested on ${product}`,
    completed: `Two-factor authentication disabled on ${product}`,
  },
  intro: {
    started:
      `Someone asked to restore access to your ${product} account after losing the ` +
      'authenticator and every recovery code. If nobody cancels the request, two-factor ' +
      'authentication will be disabled after the safety delay.',
    completed:
      `The waiting period of your two-factor recovery on ${product} is over. Two-factor ` +
      'authentication is now disabled, and every session of the account has been ended.',
  },
  when: (when) => `When: ${when}`,
  cancelWarning:
    'If you still have your authenticator or one recovery code, or if you did not make this ' +
    'request, cancel it now. Cancelling keeps two-factor authentication enabled.',
  cancelButton: 'Cancel recovery',
  signInButton: 'Sign in again',
  manual: 'If the button does not work, copy this address into your browser:',
});
