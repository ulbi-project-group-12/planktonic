import type { ReauthCodeCopy } from '../reauth-code.copy.js';

/** The re-authentication code letter in English; `product` is the display name. */
export const reauthCodeEn = (product: string): ReauthCodeCopy => ({
  subject: (code) => `${code} is your ${product} confirmation code`,
  intro: `Someone signed in to your ${product} account asked to confirm it is you before changing its security settings.`,
  codeIntro: 'Enter this code to confirm:',
  expiry: (minutes) =>
    `The code works once and expires in ${String(minutes)} minutes. ` +
    'Requesting a new code cancels this one.',
  notYou:
    'If it was not you, do not share the code: someone may be using your account. ' +
    'Sign out of the sessions you do not recognize in the security settings.',
  button: 'Open security settings',
  manual: 'If the button does not work, copy this address into your browser:',
});
