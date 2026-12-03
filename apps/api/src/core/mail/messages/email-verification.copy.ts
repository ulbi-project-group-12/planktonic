/** The words of the confirmation letter in one language; templates/email-verification.ts lays them out. */
export interface EmailVerificationCopy {
  subject: string;
  intro: string;
  button: string;
  expiry: (hours: number) => string;
  ignore: string;
  manual: string;
}
