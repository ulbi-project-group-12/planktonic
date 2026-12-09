'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MailOpen, MailPlus } from 'lucide-react';
import { EMAIL_LINK_TTL_MINUTES } from '@app/contracts';
import { routes } from '@/shared/config';
import { Link } from '@/shared/ui';
import { CheckEmail, type EmailLinkTwoFactorChallenge } from './check-email';
import { EmailLinkCard } from './email-link-card';
import { RequestForm } from './request-form';

/**
 * Passwordless sign-in: the address form, then "check your email" with the code field. The
 * address stays in memory only, for the code and for "send a new email".
 */
export function EmailLinkPage({ next }: { next?: string } = {}) {
  const t = useTranslations('auth.emailLink');
  const tFactor = useTranslations('auth.login.twoFactor');
  const [sent, setSent] = useState<{ email: string; minutes: number }>();
  const [twoFactor, setTwoFactor] = useState<EmailLinkTwoFactorChallenge>();

  if (sent) {
    return (
      <EmailLinkCard
        title={twoFactor ? tFactor('title') : t('sent.title')}
        subtitle={
          twoFactor
            ? tFactor('emailLinkSubtitle')
            : t.rich('sent.subtitle', {
                email: sent.email,
                minutes: sent.minutes,
                strong: (chunks) => <span className="font-bold break-all">{chunks}</span>,
              })
        }
      >
        {twoFactor ? null : (
          <MailOpen
            className="mx-auto size-10 text-brand-primary dark:text-brand-text"
            aria-hidden
          />
        )}
        <CheckEmail
          email={sent.email}
          next={next}
          twoFactor={twoFactor}
          onTwoFactor={(challenge) => {
            setTwoFactor(challenge);
          }}
          onChangeEmail={() => {
            setTwoFactor(undefined);
            setSent(undefined);
          }}
        />
      </EmailLinkCard>
    );
  }

  return (
    <EmailLinkCard title={t('request.title')} subtitle={t('request.subtitle')}>
      <MailPlus className="mx-auto size-10 text-brand-primary dark:text-brand-text" aria-hidden />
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
