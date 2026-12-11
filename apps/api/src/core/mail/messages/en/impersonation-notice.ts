import type { ImpersonationNoticeCopy } from '../impersonation-notice.copy.js';

/** The support sign-in letter in English; `product` is the display name (UL-550). */
export const impersonationNoticeEn = (product: string): ImpersonationNoticeCopy => ({
  endedSubject: `${product} support signed out of your account`,
  endedIntro: (at) => `The support sign-in to your account ended at ${at}.`,
  subject: `${product} support signed in to your account`,
  intro: `A ${product} support administrator signed in to your account to answer a support request.`,
  reasonLabel: 'Reason',
  ticketLabel: 'Ticket',
  until: (until) => `The sign-in ends by ${until}.`,
  readOnly:
    'It is read-only: support sees what you see in public channels, nothing in private channels or direct messages, and cannot write, change or delete anything.',
  endIt: 'You can end it at any time under Settings → Sessions.',
});
