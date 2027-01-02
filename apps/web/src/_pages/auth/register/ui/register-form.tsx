'use client';

import { useId, useState, type SyntheticEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type FieldError } from 'react-hook-form';
import { Eye, EyeOff } from 'lucide-react';
import { PASSWORD_MIN_LENGTH, RegisterRequestSchema, type RegisterRequest } from '@app/contracts';
import { PrivacyLink, SHOWN_TEXTS, TermsLink } from '@/widgets/legal-texts';
import {
  getApiErrorCode,
  getApiIssues,
  hasApiStatus,
  isApiError,
  useAuthRegister,
  useApiErrorText,
} from '@/shared/api';
import { readPendingInvite, routes, saveVerificationContinuation } from '@/shared/config';
import { Alert, Button, Checkbox, Field, Input } from '@/shared/ui';
import { validationMessage, type RegisterField } from '../model/messages';

const FIELDS: readonly RegisterField[] = ['name', 'email', 'password', 'confirmPassword'];

function PasswordVisibilityButton({
  visible,
  showLabel,
  hideLabel,
  onToggle,
}: {
  visible: boolean;
  showLabel: string;
  hideLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      // The name says what a press does; an aria-pressed on top would announce the state twice.
      aria-label={visible ? hideLabel : showLabel}
      className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-fg-muted transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:outline-none"
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      {visible ? <EyeOff className="size-5" aria-hidden /> : <Eye className="size-5" aria-hidden />}
    </button>
  );
}

/**
 * Registration form: validated with the contract's `RegisterRequestSchema`, the same schema the
 * api uses. A 409 lands on the email field, field issues of a 400 (e.g. a weak password) land on
 * their fields, a refused email domain on the email; a refused registration, a server error or a network failure shows a banner and keeps the entered values.
 * On success the user goes to the login screen.
 *
 * One checkbox accepts both legal texts. It is kept outside the form's schema, where the consent is
 * optional for older apps, and is checked on submit together with it; a registration carries the
 * versions of the texts shown here.
 */
export function RegisterForm({ next }: { next?: string } = {}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const apiErrorText = useApiErrorText();
  const registerUser = useAuthRegister();
  const [submitError, setSubmitError] = useState<string>();
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [termsError, setTermsError] = useState(false);
  const termsCheckboxId = useId();
  // The checkbox is named by the whole sentence, its two links included.
  const consentIds = ['terms-prefix', 'terms', 'policy-prefix', 'policy'].map(
    (part) => `${termsCheckboxId}-${part}`,
  );
  const [termsPrefixId, termsLinkId, policyPrefixId, policyLinkId] = consentIds;
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [confirmPasswordVisible, setConfirmPasswordVisible] = useState(false);
  const {
    register,
    handleSubmit,
    setError,
    getValues,
    formState: { errors },
  } = useForm<RegisterRequest>({
    resolver: zodResolver(RegisterRequestSchema),
    defaultValues: { name: '', email: '', password: '', confirmPassword: '' },
  });

  // What the schema would send for the field right now: name and email are trimmed by it.
  const currentValue = (field: RegisterField) => {
    const value = getValues(field);
    return field === 'name' || field === 'email' ? value.trim() : value;
  };

  const submitValid = handleSubmit(
    async (values) => {
      setSubmitError(undefined);
      if (!termsAccepted) return;
      try {
        const inviteToken = readPendingInvite();
        await registerUser.mutateAsync({
          data: { ...values, consent: SHOWN_TEXTS, ...(inviteToken ? { inviteToken } : {}) },
        });
        saveVerificationContinuation(next);
        router.push(routes.login(next));
      } catch (error) {
        if (hasApiStatus(error, 409)) {
          // The fields stay editable during the request: "taken" is about the address that was
          // sent, so it is not shown next to one the user has typed since.
          if (currentValue('email') === values.email) {
            setError(
              'email',
              { type: 'server', message: apiErrorText(error, 'auth.email_taken') },
              { shouldFocus: true },
            );
          }
          return;
        }
        if (getApiErrorCode(error)?.code === 'auth.email_domain_not_allowed') {
          // About the address, like the 409.
          if (currentValue('email') === values.email) {
            setError(
              'email',
              { type: 'server', message: apiErrorText(error) },
              { shouldFocus: true },
            );
          }
          return;
        }
        // Registration is closed or needs an invitation, or the api cannot tell now (UL-962).
        if (hasApiStatus(error, 403) || hasApiStatus(error, 503)) {
          setSubmitError(apiErrorText(error));
          return;
        }
        if (isApiError(error)) {
          let recognised = false;
          let focused = false;
          for (const issue of getApiIssues(error)) {
            const field = FIELDS.find((name) => name === issue.path);
            if (!field) continue;
            recognised = true;
            // Same as the 409: an issue about a value the user has already changed is not shown.
            if (currentValue(field) !== values[field]) continue;
            setError(
              field,
              { type: 'server', message: apiErrorText(issue) },
              { shouldFocus: !focused },
            );
            focused = true;
          }
          // The api answered, so the connection is fine: do not send the user to check it.
          if (!recognised) setSubmitError(apiErrorText({ code: 'server.internal' }));
          return;
        }
        setSubmitError(tCommon('errors.network'));
      }
    },
    () => {
      // Invalid fields: the banner of the previous attempt no longer describes what is wrong.
      setSubmitError(undefined);
    },
  );

  const onSubmit = (event: SyntheticEvent<HTMLFormElement>) => {
    // The field errors and the terms error show together, so one submit reveals everything to fix.
    setTermsError(!termsAccepted);
    return submitValid(event);
  };

  const errorText = (field: RegisterField, error: FieldError | undefined) => {
    if (!error) return undefined;
    return error.type === 'server' ? error.message : validationMessage(t, field, error.type);
  };

  return (
    <form onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
      {submitError ? (
        <Alert palette="danger" title={t('register.form.failed')} description={submitError} />
      ) : null}
      {/* The mockup shows no required markers: every field is required, aria-required says so. */}
      <Field label={t('register.form.name')} error={errorText('name', errors.name)}>
        <Input
          autoComplete="name"
          placeholder={t('register.form.namePlaceholder')}
          aria-required
          autoFocus
          {...register('name')}
        />
      </Field>
      <Field label={t('fields.email')} error={errorText('email', errors.email)}>
        <Input
          type="email"
          autoComplete="email"
          placeholder={t('fields.emailPlaceholder')}
          aria-required
          {...register('email')}
        />
      </Field>
      <Field
        label={t('fields.password')}
        // The length error says the same thing, so the hint steps aside for an error.
        hint={
          errors.password
            ? undefined
            : t('register.form.passwordHint', { min: PASSWORD_MIN_LENGTH })
        }
        error={errorText('password', errors.password)}
      >
        <Input
          type={passwordVisible ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder="••••••••"
          aria-required
          className="pl-3 pr-1.5"
          action={
            <PasswordVisibilityButton
              visible={passwordVisible}
              showLabel={t('passwordToggle.showPassword')}
              hideLabel={t('passwordToggle.hidePassword')}
              onToggle={() => {
                setPasswordVisible((visible) => !visible);
              }}
            />
          }
          {...register('password')}
        />
      </Field>
      <Field
        label={t('register.form.confirmPassword')}
        error={errorText('confirmPassword', errors.confirmPassword)}
      >
        <Input
          type={confirmPasswordVisible ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder="••••••••"
          aria-required
          className="pl-3 pr-1.5"
          action={
            <PasswordVisibilityButton
              visible={confirmPasswordVisible}
              showLabel={t('passwordToggle.showConfirmPassword')}
              hideLabel={t('passwordToggle.hideConfirmPassword')}
              onToggle={() => {
                setConfirmPasswordVisible((visible) => !visible);
              }}
            />
          }
          {...register('confirmPassword')}
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start gap-2.5">
          <Checkbox
            id={termsCheckboxId}
            aria-labelledby={consentIds.join(' ')}
            checked={termsAccepted}
            onCheckedChange={(checked) => {
              setTermsAccepted(checked);
              if (checked) setTermsError(false);
            }}
            aria-invalid={termsError || undefined}
            aria-describedby={termsError ? 'register-terms-error' : undefined}
          />
          <div className="min-w-0 flex-1 text-body-s leading-5 text-fg-primary">
            <label
              htmlFor={termsCheckboxId}
              id={termsPrefixId}
              className="cursor-pointer select-none"
            >
              {t('register.form.termsPrefix')}
            </label>{' '}
            <TermsLink
              id={termsLinkId}
              onAccept={() => {
                setTermsAccepted(true);
                setTermsError(false);
              }}
            >
              {t('register.form.termsLink')}
            </TermsLink>{' '}
            <label
              htmlFor={termsCheckboxId}
              id={policyPrefixId}
              className="cursor-pointer select-none"
            >
              {t('register.form.policyPrefix')}
            </label>{' '}
            <PrivacyLink id={policyLinkId}>{t('register.form.policyLink')}</PrivacyLink>
          </div>
        </div>
        {termsError ? (
          <p id="register-terms-error" className="text-caption text-danger">
            {t('register.form.termsRequired')}
          </p>
        ) : null}
      </div>
      <Button
        type="submit"
        size="l"
        loading={registerUser.isPending}
        disabled={!termsAccepted}
        className="w-full"
      >
        {t('register.form.submit')}
      </Button>
    </form>
  );
}
