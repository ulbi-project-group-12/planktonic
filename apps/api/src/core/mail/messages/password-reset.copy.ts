/** The words of the password reset letter in one language; templates/password-reset.ts lays them out. */
export interface PasswordResetCopy {
  subject: string;
  intro: string;
  button: string;
  expiry: (minutes: number) => string;
  ignore: string;
  manual: string;
}
