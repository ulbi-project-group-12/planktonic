/** The words of the re-authentication code letter in one language; templates/reauth-code.ts lays them out. */
export interface ReauthCodeCopy {
  subject: (code: string) => string;
  intro: string;
  codeIntro: string;
  expiry: (minutes: number) => string;
  /** What to do when the request was not the recipient's. */
  notYou: string;
  button: string;
  manual: string;
}
