/** The words of the sign-in letter in one language; templates/sign-in-link.ts lays them out. */
export interface SignInLinkCopy {
  subject: (code: string) => string;
  intro: string;
  button: string;
  codeIntro: string;
  expiry: (minutes: number) => string;
  ignore: string;
  manual: string;
}
