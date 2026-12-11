/** The words of the support sign-in letter in one language; templates/impersonation-notice.ts lays them out. */
export interface ImpersonationNoticeCopy {
  endedSubject: string;
  endedIntro: (at: string) => string;
  subject: string;
  intro: string;
  reasonLabel: string;
  ticketLabel: string;
  until: (until: string) => string;
  readOnly: string;
  endIt: string;
}
