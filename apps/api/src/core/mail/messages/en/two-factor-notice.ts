import type { TwoFactorNoticeCopy } from '../two-factor-notice.copy.js';

/** The two-factor notice in English; `product` is the display name. */
export const twoFactorNoticeEn = (product: string): TwoFactorNoticeCopy => ({
  subject: {
    enabled: `Two-factor authentication enabled on ${product}`,
    disabled: `Two-factor authentication disabled on ${product}`,
    'recovery-codes-reissued': `Recovery codes reissued on ${product}`,
  },
  intro: {
    enabled:
      `Two-factor authentication was just enabled for your ${product} account. ` +
      'Signing in now requires a code from your authenticator app.',
    disabled:
      `Two-factor authentication was just disabled for your ${product} account. ` +
      'Signing in no longer requires a code from an authenticator app.',
    'recovery-codes-reissued':
      `The recovery codes of your ${product} account were just reissued. ` +
      'The previous codes no longer work.',
  },
  when: (when) => `When: ${when}`,
  device: (device) => `Device: ${device}`,
  notYou:
    'If it was not you, someone else may have access to your account. ' +
    'Check two-factor authentication in the security settings, and end the sessions you do not ' +
    'recognise under Settings → Devices.',
  button: 'Open security settings',
  manual: 'If the button does not work, copy this address into your browser:',
});
