'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CircleCheck, Link2Off, MailCheck } from 'lucide-react';
import { hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Spinner } from '@/shared/ui';
import { useConfirmEmail } from '../api/email-verification';
import { VerifyEmailCard } from './verify-email-card';

/**
 * The page an email link opens. It sends the token once on mount — the ref guards the StrictMode
 * double effect, so the second run of dev does not turn a fresh link into "already used" — then
 * shows one outcome: confirmed → sign in, already used → sign in, expired or unknown → ask for a
 * new letter. Any other failure offers a retry.
 */
export function VerifyLinkCard({ token }: Readonly<{ token: string }>) {
  const t = useTranslations('auth.verifyEmail');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  const { mutate, status, error } = useConfirmEmail();
  const sentRef = useRef(false);

  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    mutate(token);
  }, [mutate, token]);

  const goTo = (path: string) => () => {
    router.push(path);
  };

  if (status === 'success') {
    return (
      <VerifyEmailCard title={t('link.confirmedTitle')} subtitle={t('link.confirmedSubtitle')}>
        <CircleCheck className="mx-auto size-10 text-success" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={goTo(routes.login())}>
          {t('signIn')}
        </Button>
      </VerifyEmailCard>
    );
  }

  if (hasApiStatus(error, 409)) {
    return (
      <VerifyEmailCard title={t('link.usedTitle')} subtitle={t('link.usedSubtitle')}>
        <MailCheck className="mx-auto size-10 text-info-hover dark:text-info" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={goTo(routes.login())}>
          {t('signIn')}
        </Button>
      </VerifyEmailCard>
    );
  }

  if (hasApiStatus(error, 410)) {
    return (
      <VerifyEmailCard title={t('link.expiredTitle')} subtitle={t('link.expiredSubtitle')}>
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        <Button type="button" size="l" fullWidth onClick={goTo(routes.verifyEmail())}>
          {t('link.requestNew')}
        </Button>
      </VerifyEmailCard>
    );
  }

  if (status === 'error') {
    return (
      <VerifyEmailCard title={t('link.failedCardTitle')}>
        <Alert
          palette="danger"
          title={t('link.failedTitle')}
          description={
            isApiError(error)
              ? apiErrorText({ code: 'server.internal' })
              : tCommon('errors.network')
          }
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              mutate(token);
            },
          }}
        />
      </VerifyEmailCard>
    );
  }

  return (
    <VerifyEmailCard title={t('link.pending')}>
      <div className="flex justify-center py-4">
        <Spinner />
      </div>
    </VerifyEmailCard>
  );
}
