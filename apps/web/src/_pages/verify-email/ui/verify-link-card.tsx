'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CircleCheck, Link2Off, MailCheck } from 'lucide-react';
import { getAuthMeQueryKey, hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { readVerificationContinuation, routes } from '@/shared/config';
import { Alert, Button } from '@/shared/ui';
import { useConfirmEmail } from '../api/email-verification';
import { VerifyEmailCard } from './verify-email-card';

/**
 * The page an email link opens. Opening it spends nothing: the token is sent only when the
 * person presses "Confirm", so a mail scanner that follows links cannot use it up. One outcome
 * then replaces the card: confirmed → sign in, already used → sign in, expired or unknown → ask
 * for a new letter. Any other failure offers a retry — the token is not spent by a failed
 * request, so pressing again is safe.
 */
export function VerifyLinkCard({
  token,
  onRequestNew,
}: Readonly<{
  token: string;
  /**
   * Leaves the link page for the "confirm your email" screen, where the resend button is. A push
   * to /verify-email would keep this page: the address is the same route and the token is gone
   * from it.
   */
  onRequestNew: () => void;
}>) {
  const t = useTranslations('auth.verifyEmail');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  const queryClient = useQueryClient();
  const confirm = useConfirmEmail();
  const [error, setError] = useState<unknown>();

  const goTo = (path: string) => () => {
    router.push(path);
  };
  // Confirming keeps the password (UL-468): the login page offers it and the email link.
  const signIn = goTo(routes.login(readVerificationContinuation()));

  const onConfirm = async () => {
    setError(undefined);
    try {
      await confirm.mutateAsync({ data: { token } });
      // The session gate reads the flag from the profile: a cached "unconfirmed" answer would
      // keep bouncing a confirmed account back here.
      await queryClient.invalidateQueries({ queryKey: getAuthMeQueryKey() });
    } catch (failure) {
      setError(failure);
    }
  };

  if (confirm.isSuccess) {
    return (
      <VerifyEmailCard title={t('link.confirmedTitle')} subtitle={t('link.confirmedSubtitle')}>
        <CircleCheck className="mx-auto size-10 text-success" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={signIn}>
          {t('signIn')}
        </Button>
      </VerifyEmailCard>
    );
  }

  if (hasApiStatus(error, 409)) {
    return (
      <VerifyEmailCard title={t('link.usedTitle')} subtitle={t('link.usedSubtitle')}>
        <MailCheck className="mx-auto size-10 text-info-hover dark:text-info" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={signIn}>
          {t('signIn')}
        </Button>
      </VerifyEmailCard>
    );
  }

  if (hasApiStatus(error, 410)) {
    return (
      <VerifyEmailCard title={t('link.expiredTitle')} subtitle={t('link.expiredSubtitle')}>
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={onRequestNew}>
          {t('link.requestNew')}
        </Button>
      </VerifyEmailCard>
    );
  }

  return (
    <VerifyEmailCard title={t('link.title')} subtitle={t('link.subtitle')}>
      {error !== undefined ? (
        <Alert
          palette="danger"
          title={t('link.failedTitle')}
          description={
            isApiError(error)
              ? apiErrorText({ code: 'server.internal' })
              : tCommon('errors.network')
          }
        />
      ) : null}
      <Button
        type="button"
        size="l"
        fullWidth
        autoFocus
        loading={confirm.isPending}
        onClick={() => {
          void onConfirm();
        }}
      >
        {t('link.submit')}
      </Button>
    </VerifyEmailCard>
  );
}
