/**
 * The words of the "daily limit of sign-in codes is spent" letter (UL-936) in one language;
 * templates/two-factor-sign-in-limit.ts lays them out.
 */
export interface TwoFactorSignInLimitCopy {
  subject: string;
  intro: string;
  /** Line with the time of the refused attempt; `when` is already formatted (UTC). */
  when: (when: string) => string;
  /** What the limit means for the recipient, and which way in stays open. */
  effect: string;
  /** What to do when the attempts were not the recipient's. */
  notYou: string;
  button: string;
  manual: string;
}
