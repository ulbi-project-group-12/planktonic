import type { SignInLinkCopy } from '../sign-in-link.copy.js';

/** The sign-in letter in English; `product` is the display name. */
export const signInLinkEn = (product: string): SignInLinkCopy => ({
  subject: (code) => `${code} is your ${product} sign-in code`,
  intro: `Someone asked to sign in to ${product} with this email address.`,
  button: `Sign in to ${product}`,
  codeIntro: 'Or enter this code on the sign-in page:',
  expiry: (minutes) =>
    `The link and the code work once and expire in ${String(minutes)} minutes. ` +
    'Requesting a new letter cancels this one.',
  ignore: 'If it was not you, ignore this letter: nobody can sign in without it.',
  manual: 'If the button does not work, copy this address into your browser:',
});
