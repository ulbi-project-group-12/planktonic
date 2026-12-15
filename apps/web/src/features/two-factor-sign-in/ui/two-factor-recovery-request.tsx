'use client';

import { useMutation } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { authTwoFactorRecoveryRequest, isApiError, useApiErrorText } from '@/shared/api';
import { getBrowserTimeZone } from '@/shared/i18n';
import { Alert, Button, Typography } from '@/shared/ui';

/** The self-service recovery action of the second-factor sign-in step (UL-486). */
export function TwoFactorRecoveryRequest({ ticket }: Readonly<{ ticket: string }>) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const apiErrorText = useApiErrorText();
  const [open, setOpen] = useState(false);
  const [executeAt, setExecuteAt] = useState<string>();
  const [error, setError] = useState<string>();
  const requestRecovery = useMutation({
    mutationFn: () => authTwoFactorRecoveryRequest({ ticket }),
  });

  if (executeAt) {
    const timeZone = getBrowserTimeZone();
    return (
      <Alert
        palette="info"
        title={t('login.twoFactor.recovery.sentTitle')}
        description={t('login.twoFactor.recovery.sentDescription', {
          time: format.dateTime(new Date(executeAt), {
            dateStyle: 'medium',
            timeStyle: 'short',
            ...(timeZone ? { timeZone } : {}),
          }),
        })}
      />
    );
  }

  if (!open) {
    return (
      <Button
        type="button"
        variant="subtle"
        size="s"
        fullWidth
        onClick={() => {
          setOpen(true);
        }}
      >
        {t('login.twoFactor.recovery.link')}
      </Button>
    );
  }

  return (
    <div className="flex w-full flex-col gap-3 rounded-xl border border-line bg-sunken p-4">
      <Typography as="h2" size="body-s" weight="700">
        {t('login.twoFactor.recovery.title')}
      </Typography>
      <Typography as="p" size="body-xs" color="text-secondary" className="leading-5">
        {t('login.twoFactor.recovery.description')}
      </Typography>
      {error ? (
        <Alert palette="danger" title={t('login.twoFactor.recovery.failed')} description={error} />
      ) : null}
      <Button
        type="button"
        size="m"
        fullWidth
        loading={requestRecovery.isPending}
        onClick={() => {
          setError(undefined);
          void requestRecovery
            .mutateAsync()
            .then((result) => {
              setExecuteAt(result.executeAt);
            })
            .catch((cause: unknown) => {
              setError(isApiError(cause) ? apiErrorText(cause) : tCommon('errors.network'));
            });
        }}
      >
        {t('login.twoFactor.recovery.submit')}
      </Button>
    </div>
  );
}
