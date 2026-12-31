import type { AccountStatusCopy } from '../account-status.copy.js';

/** English: the letters about a closed and a reopened account (UL-565). */
export const accountStatusEn = (product: string): AccountStatusCopy => ({
  blockedSubject: `Your ${product} account is blocked`,
  blockedIntro: `An administrator blocked your ${product} account. You are signed out on every device and cannot sign in.`,
  reasonLabel: 'Reason',
  blockedHelp: 'If you think this is a mistake, contact support.',
  unblockedSubject: `Your ${product} account is active again`,
  unblockedIntro: `An administrator unblocked your ${product} account. You can sign in again; your workspaces and roles are as they were.`,
  unblockedHelp: 'If you cannot sign in, contact support.',
});
