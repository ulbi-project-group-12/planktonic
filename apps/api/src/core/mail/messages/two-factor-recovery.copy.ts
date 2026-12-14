/** The stage a two-factor recovery letter reports (UL-486). */
export type TwoFactorRecoveryStage = 'started' | 'completed';

/** The words of a two-factor recovery letter in one language. */
export interface TwoFactorRecoveryCopy {
  subject: Record<TwoFactorRecoveryStage, string>;
  intro: Record<TwoFactorRecoveryStage, string>;
  /** Line with the moment recovery completes or completed; `when` is already formatted (UTC). */
  when: (when: string) => string;
  /** What to do while recovery is still waiting. */
  cancelWarning: string;
  cancelButton: string;
  /** What the recipient does after completion. */
  signInButton: string;
  manual: string;
}
