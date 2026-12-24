'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type FieldError } from 'react-hook-form';
import { Eye, EyeOff } from 'lucide-react';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type PasswordResetConfirmRequest,
  type PasswordResetConfirmResponse,
  PasswordResetConfirmRequestSchema,
} from '@app/contracts';
import {
  getApiIssues,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useAuthConfirmPasswordReset,
} from '@/shared/api';
import { Alert, Button, Field, Input } from '@/shared/ui';

type ResetField = 'password' | 'confirmPassword';

const FIELDS: readonly ResetField[] = ['password', 'confirmPassword'];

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
 * The new-password form of the reset page: validated with the same contract schema the api uses.
 * Field issues of a 400 (weak password, mismatch) land next to their fields; the uniform 410
 * means the token is dead and the page takes over; rate limiting and network failures show
 * alerts and keep the typed passwords. The token arrives in memory only: it comes from the URL
 * fragment, which never reaches a server.
 */
export function ResetPasswordForm({
  token,
  onSuccess,
  onInvalidLink,
}: {
  token: string;
  onSuccess: (remaining: PasswordResetConfirmResponse['remaining']) => void;
  onInvalidLink: () => void;
}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const confirmReset = useAuthConfirmPasswordReset();
  // The button is blocked only from the next render: a second submit before it must not send again,
  // or its 410 for the token just spent would replace the success.
  const sendingRef = useRef(false);
  const [submitError, setSubmitError] = useState<string>();
  const [rateLimited, setRateLimited] = useState(false);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [confirmPasswordVisible, setConfirmPasswordVisible] = useState(false);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<PasswordResetConfirmRequest>({
    resolver: zodResolver(PasswordResetConfirmRequestSchema),
    defaultValues: { token, password: '', confirmPassword: '' },
  });

  const onSubmit = handleSubmit(
    async (values) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setSubmitError(undefined);
      setRateLimited(false);
      try {
        const { remaining } = await confirmReset.mutateAsync({
          data: { token, password: values.password, confirmPassword: values.confirmPassword },
        });
        onSuccess(remaining);
      } catch (error) {
        if (hasApiStatus(error, 410)) {
          onInvalidLink();
          return;
        }
        if (isApiError(error)) {
          if (error.status === 429) {
            setRateLimited(true);
            return;
          }
          let recognised = false;
          let focused = false;
          for (const issue of getApiIssues(error)) {
            const field = FIELDS.find((name) => name === issue.path);
            if (!field) continue;
            recognised = true;
            setError(
              field,
              { type: 'server', message: apiErrorText(issue) },
              { shouldFocus: !focused },
            );
            focused = true;
          }
          // The api answered, so the connection is fine: do not send the user to check it.
          if (!recognised) setSubmitError(apiErrorText(error));
          return;
        }
        setSubmitError(tCommon('errors.network'));
      } finally {
        sendingRef.current = false;
      }
    },
    () => {
      // Invalid fields: the banner of the previous attempt no longer describes what is wrong.
      setSubmitError(undefined);
    },
  );

  const errorText = (field: ResetField, error: FieldError | undefined) => {
    if (!error) return undefined;
    if (error.type === 'server') return error.message;
    switch (field) {
      case 'password':
        if (error.type === 'too_big') {
          return t('validation.passwordTooLong', { max: PASSWORD_MAX_LENGTH });
        }
        return t('validation.passwordTooShort', { min: PASSWORD_MIN_LENGTH });
      case 'confirmPassword':
        return t('validation.passwordsMismatch');
    }
  };

  return (
    <form onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
      {rateLimited ? (
        <Alert palette="warning" title={t('resetPassword.rateLimited')} />
      ) : submitError ? (
        <Alert palette="danger" title={t('resetPassword.failed')} description={submitError} />
      ) : null}
      <Field
        label={t('resetPassword.password')}
        hint={
          errors.password
            ? undefined
            : t('resetPassword.passwordHint', { min: PASSWORD_MIN_LENGTH })
        }
        error={errorText('password', errors.password)}
      >
        <Input
          type={passwordVisible ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder="••••••••"
          aria-required
          autoFocus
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
        label={t('resetPassword.confirmPassword')}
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
      <Button
        type="submit"
        size="l"
        fullWidth
        loading={confirmReset.isPending}
        className="text-[15px] leading-6"
      >
        {t('resetPassword.submit')}
      </Button>
    </form>
  );
}
