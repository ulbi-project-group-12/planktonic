/** The words of the password-changed notice in one language; templates/password-changed.ts lays them out. */
export interface PasswordChangedCopy {
  subject: string;
  intro: string;
  /** Line with the time of the change; `when` is already formatted (UTC). */
  when: (when: string) => string;
  /** Line with the device; written only when known. */
  device: (device: string) => string;
  /** Written only when the change cancelled a started two-factor recovery (UL-811). */
  recoveryCancelled: string;
  /** What to do when the change was not the recipient's. */
  notYou: string;
  button: string;
  manual: string;
}
