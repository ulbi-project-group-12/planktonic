/** The change a two-factor notice reports (UL-485). */
export type TwoFactorNoticeEvent = 'enabled' | 'disabled' | 'recovery-codes-reissued';

/** The words of the two-factor notice in one language; templates/two-factor-notice.ts lays them out. */
export interface TwoFactorNoticeCopy {
  subject: Record<TwoFactorNoticeEvent, string>;
  intro: Record<TwoFactorNoticeEvent, string>;
  /** Line with the time of the change; `when` is already formatted (UTC). */
  when: (when: string) => string;
  /** Line with the device; `device` is browser and OS, joined. Written only when known. */
  device: (device: string) => string;
  /** What to do when the change was not the recipient's. */
  notYou: string;
  button: string;
  manual: string;
}
