import { EMAIL_MAX_LENGTH, PASSWORD_MAX_LENGTH } from '@app/contracts';
import type { useTranslations } from 'next-intl';

export type LoginField = 'email' | 'password';

type AuthT = ReturnType<typeof useTranslations<'auth'>>;

/**
 * The text of a client-side validation error, in the interface language. The form validates with
 * the contract's `LoginRequestSchema` as is (one schema for web and api); its messages are
 * English, so the form shows its own text, chosen by field and zod issue code (react-hook-form's
 * `type`).
 */
export function validationMessage(t: AuthT, field: LoginField, type: string | undefined): string {
  switch (field) {
    case 'email':
      if (type === 'too_big') return t('validation.emailTooLong', { max: EMAIL_MAX_LENGTH });
      return t('validation.emailInvalid');
    case 'password':
      if (type === 'too_big') return t('validation.passwordTooLong', { max: PASSWORD_MAX_LENGTH });
      return t('validation.passwordRequired');
  }
}
