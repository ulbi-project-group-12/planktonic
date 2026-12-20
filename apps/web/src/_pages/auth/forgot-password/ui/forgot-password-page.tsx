'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MailOpen, MailPlus } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { routes } from '@/shared/config';
import { BrandMark, Link, Typography } from '@/shared/ui';
import { ForgotPasswordForm } from './forgot-password-form';

/**
 * Password recovery: the address form, then the uniform "check your email" state. The sent
 * state looks the same whether or not the address belongs to an account, so the screen reveals
 * nothing about registered emails.
 */
export function ForgotPasswordPage() {
  const t = useTranslations('auth.forgotPassword');
  const [sent, setSent] = useState<{ email: string; minutes: number }>();

  if (sent) {
    return (
      <ForgotPasswordCard
        title={t('sent.title')}
        subtitle={t.rich('sent.subtitle', {
          email: sent.email,
          minutes: sent.minutes,
          strong: (chunks) => <span className="font-bold break-all">{chunks}</span>,
        })}
      >
        <MailOpen className="mx-auto size-10 text-brand-primary dark:text-brand-text" aria-hidden />
        <Typography as="p" size="body-s" color="text-secondary" className="text-center">
          {t('sent.spamHint')}
        </Typography>
        <p className="text-center">
          <Link href={routes.login()} className="font-bold leading-6">
            {t('backToLogin')}
          </Link>
        </p>
      </ForgotPasswordCard>
    );
  }

  return (
    <ForgotPasswordCard title={t('title')} subtitle={t('subtitle')}>
      <MailPlus className="mx-auto size-10 text-brand-primary dark:text-brand-text" aria-hidden />
      <ForgotPasswordForm
        onSent={(email, minutes) => {
          setSent({ email, minutes });
        }}
      />
      <p className="text-center">
        <Link href={routes.login()} className="font-bold leading-6">
          {t('backToLogin')}
        </Link>
      </p>
    </ForgotPasswordCard>
  );
}

/** The auth card of the forgot-password screens: logo, centred title and subtitle, content. */
function ForgotPasswordCard({
  title,
  subtitle,
  children,
}: Readonly<{ title: string; subtitle?: React.ReactNode; children?: React.ReactNode }>) {
  return (
    <main className="flex min-h-[calc(100svh-4rem)] items-center justify-center bg-app p-4">
      <div className="flex w-full max-w-[400px] flex-col gap-5 rounded-2xl border border-line bg-surface p-8">
        <div className="flex items-center justify-center gap-3">
          <BrandMark className="size-10" />
          <Typography as="span" size="body-l" weight="700" className="leading-6 tracking-[-0.18px]">
            {PRODUCT_DISPLAY_NAME}
          </Typography>
        </div>
        <div className="flex flex-col items-center gap-1 text-center">
          <Typography as="h1" size="h4" weight="700" className="tracking-[-0.12px]">
            {title}
          </Typography>
          {subtitle ? (
            <Typography as="p" size="body-s" color="text-secondary">
              {subtitle}
            </Typography>
          ) : null}
        </div>
        {children}
      </div>
    </main>
  );
}
