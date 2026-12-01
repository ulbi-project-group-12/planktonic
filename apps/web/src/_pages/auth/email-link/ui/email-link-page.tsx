'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { EMAIL_LINK_TTL_MINUTES } from '@app/contracts';
import { routes } from '@/shared/config';
import { Link } from '@/shared/ui';
import { CheckEmail } from './check-email';
import { EmailLinkCard } from './email-link-card';
import { RequestForm } from './request-form';

/**
 * Passwordless sign-in: the address form, then "check your email" with the code field. The
 * address stays in memory only, for the code and for "send a new email".
 */
export function EmailLinkPage({ next }: { next?: string } = {}) {
  const t = useTranslations('auth.emailLink');
  const [sent, setSent] = useState<{ email: string; minutes: number }>();

  if (sent) {
    return (
      <EmailLinkCard
        title={t('sent.title')}
        subtitle={t.rich('sent.subtitle', {
          email: sent.email,
          minutes: sent.minutes,
          strong: (chunks) => <span className="font-bold break-all">{chunks}</span>,
        })}
      >
        <CheckEmail
          email={sent.email}
          next={next}
          onChangeEmail={() => {
            setSent(undefined);
          }}
        />
      </EmailLinkCard>
    );
  }

  return (
    <EmailLinkCard title={t('request.title')} subtitle={t('request.subtitle')}>
      <RequestForm
        next={next}
        onSent={(email, minutes = EMAIL_LINK_TTL_MINUTES) => {
          setSent({ email, minutes });
        }}
      />
      <p className="text-center">
        <Link href={routes.login(next)} className="font-bold leading-6">
          {t('request.backToPassword')}
        </Link>
      </p>
    </EmailLinkCard>
  );
}
