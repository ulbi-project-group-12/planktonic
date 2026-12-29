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
  /** The number of passkeys, one item of `remaining`. */
  passkeys: (count: number) => string;
  /** Written only when something besides the password opens the account (UL-918). */
  remaining: (items: string) => string;
  /** Follows `remaining` when a passkey or a GitHub link, which the settings can remove, is there. */
  removeUnknown: string;
  /** Follows `remaining` for providers the settings cannot remove. */
  cannotRemove: (providers: string, count: number) => string;
  /** What to do when the change was not the recipient's. */
  notYou: string;
  button: string;
  manual: string;
}
