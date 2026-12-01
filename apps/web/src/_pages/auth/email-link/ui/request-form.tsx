'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm } from 'react-hook-form';
import { EMAIL_MAX_LENGTH, type EmailLinkRequest, EmailLinkRequestSchema } from '@app/contracts';
import { useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input } from '@/shared/ui';
import { useRequestEmailLink } from '../api/email-link';
import { linkNext } from '../model/link-next';
import { classifyFailure, type EmailLinkFailure, retryText } from '../model/errors';

export function RequestForm({
  next,
  onSent,
}: {
  next?: string;
  onSent: (email: string, minutes?: number) => void;
}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const request = useRequestEmailLink();
  const [failure, setFailure] = useState<EmailLinkFailure>();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<EmailLinkRequest>({
    resolver: zodResolver(EmailLinkRequestSchema),
    defaultValues: { email: '' },
  });

  const onSubmit = handleSubmit(async ({ email }) => {
    setFailure(undefined);
    try {
      const { expiresInMinutes } = await request.mutateAsync({ email, next: linkNext(next) });
      onSent(email, expiresInMinutes);
    } catch (error) {
      setFailure(classifyFailure(error));
    }
  });

  const emailError = errors.email
    ? errors.email.type === 'too_big'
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
        loading={isSubmitting}
        className="text-[15px] leading-6"
      >
        {t('emailLink.request.submit')}
      </Button>
    </form>
  );

  function failureAlert(failure: EmailLinkFailure) {
    switch (failure.kind) {
      case 'rateLimited':
        return (
          <Alert
            palette="warning"
            title={t('emailLink.request.rateLimited')}
            description={retryText(t, failure.retryAfterSeconds)}
          />
        );
      case 'unavailable':
        return <Alert palette="warning" title={t('emailLink.unavailable')} />;
      case 'network':
        return (
          <Alert
            palette="danger"
            title={t('emailLink.request.failed')}
            description={tCommon('errors.network')}
          />
        );
      default:
        return (
          <Alert
            palette="danger"
            title={t('emailLink.request.failed')}
            description={apiErrorText({ code: 'server.internal' })}
          />
        );
    }
  }
}
