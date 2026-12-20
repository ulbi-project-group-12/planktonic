'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import {
  EMAIL_MAX_LENGTH,
  PasswordResetRateLimitResponseSchema,
  type PasswordResetRequest,
  PasswordResetRequestSchema,
} from '@app/contracts';
import { getApiErrorCode, getApiIssues, isApiError, useApiErrorText } from '@/shared/api';
import { useAuthRequestPasswordReset } from '@/shared/api';
import { Alert, Button, Field, Input } from '@/shared/ui';

type Failure =
  { kind: 'rateLimited' } | { kind: 'unavailable' } | { kind: 'server' } | { kind: 'network' };

/** What went wrong with a reset-letter request, in the terms the screen shows. */
function classifyFailure(error: unknown): Failure {
  if (!isApiError(error)) return { kind: 'network' };
  if (error.status === 429 || PasswordResetRateLimitResponseSchema.safeParse(error.body).success) {
    return { kind: 'rateLimited' };
  }
  if (error.status === 503 || getApiErrorCode(error)?.code === 'auth.password_reset_unavailable') {
    return { kind: 'unavailable' };
  }
  return { kind: 'server' };
}

/**
 * The address form of the forgot-password page: validated with the same contract schema the api
 * uses. A 400 issue lands next to the email field; rate limiting, unavailability and network
 * failures show alerts and keep the typed address. On any well-formed answer the page switches
 * to the uniform "check your email" state, so the screen never says whether the account exists.
 */
export function ForgotPasswordForm({
  onSent,
}: {
  onSent: (email: string, expiresInMinutes: number) => void;
}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const requestReset = useAuthRequestPasswordReset();
  // The button is blocked only from the next render: a second submit before it must not send again,
  // because each letter replaces the link of the previous one.
  const sendingRef = useRef(false);
  const [failure, setFailure] = useState<Failure>();
  const [failureText, setFailureText] = useState<string>();
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<PasswordResetRequest>({
    resolver: zodResolver(PasswordResetRequestSchema),
    defaultValues: { email: '' },
  });

  const onSubmit = handleSubmit(async ({ email }) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setFailure(undefined);
    try {
      const { expiresInMinutes } = await requestReset.mutateAsync({ data: { email } });
      onSent(email, expiresInMinutes);
    } catch (error) {
      if (isApiError(error)) {
        let recognised = false;
        for (const issue of getApiIssues(error)) {
          if (issue.path !== 'email') continue;
          recognised = true;
          setError(
            'email',
            { type: 'server', message: apiErrorText(issue) },
            { shouldFocus: true },
          );
        }
        if (recognised) return;
      }
      const kind = classifyFailure(error);
      setFailure(kind);
      setFailureText(isApiError(error) ? apiErrorText(error) : undefined);
    } finally {
      sendingRef.current = false;
    }
  });

  const emailError = errors.email
    ? errors.email.type === 'server'
      ? errors.email.message
      : errors.email.type === 'too_big'
        ? t('validation.emailTooLong', { max: EMAIL_MAX_LENGTH })
        : t('validation.emailInvalid')
    : undefined;

  return (
    // method="post": a submit before hydration must not put the address into the URL.
    <form method="post" onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
      {failure ? failureAlert(failure) : null}
      <Field
        label={<span className="text-fg-secondary">{t('fields.email')}</span>}
        error={emailError}
      >
        <Input
          type="email"
          autoComplete="email"
          placeholder={t('fields.emailPlaceholder')}
          aria-required
          autoFocus
          className="px-3.5"
          {...register('email', {
            onChange: () => {
              setFailure(undefined);
            },
          })}
        />
      </Field>
      <Button
        type="submit"
        size="l"
        fullWidth
        loading={requestReset.isPending}
        className="text-[15px] leading-6"
      >
        {t('forgotPassword.submit')}
      </Button>
    </form>
  );

  function failureAlert(value: Failure) {
    switch (value.kind) {
      case 'rateLimited':
        return (
          <Alert
            palette="warning"
            title={t('forgotPassword.rateLimited')}
            description={failureText}
          />
        );
      case 'unavailable':
        return <Alert palette="warning" title={t('forgotPassword.unavailable')} />;
      case 'network':
        return (
          <Alert
            palette="danger"
            title={t('forgotPassword.failed')}
            description={tCommon('errors.network')}
          />
        );
      default:
        return (
          <Alert
            palette="danger"
            title={t('forgotPassword.failed')}
            description={failureText ?? apiErrorText({ code: 'server.internal' })}
          />
        );
    }
  }
}
