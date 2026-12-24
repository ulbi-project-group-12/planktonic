import type { PasswordChangedCopy } from '../password-changed.copy.js';

/** The password-changed notice in English; `product` is the display name. */
export const passwordChangedEn = (product: string): PasswordChangedCopy => ({
  subject: `Your ${product} password was changed`,
  intro:
    `The password of your ${product} account was just changed. ` +
    'All existing sessions were signed out.',
  when: (when) => `When: ${when}`,
  device: (device) => `Device: ${device}`,
  recoveryCancelled:
    'A request to turn off two-factor authentication was waiting on this account. This change ' +
    'cancelled it, so two-factor authentication stays on. If you made that request and still ' +
    'need it, sign in with the new password and start again.',
  passkeys: (count) => `${String(count)} ${count === 1 ? 'passkey' : 'passkeys'}`,
  remaining: (items) => `These ways into the account were not changed: ${items}.`,
  removeUnknown: 'Remove any you do not recognise in the account settings.',
  cannotRemove: (providers, count) =>
    `${providers} sign-in cannot be removed in the settings yet: check the security of ` +
    `${count === 1 ? 'that account' : 'those accounts'}.`,
  notYou:
    'If it was not you, someone else may have access to your mailbox or account. ' +
    'Open the security settings, review two-factor authentication and devices, and reset the ' +
    'password again from a device you trust.',
  button: 'Open security settings',
  manual: 'If the button does not work, copy this address into your browser:',
});
