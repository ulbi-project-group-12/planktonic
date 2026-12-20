'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { KeyRound, Link2Off, CircleCheck } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { routes } from '@/shared/config';
import { BrandMark, Link, Spinner, Typography } from '@/shared/ui';
import { takeResetToken } from '../model/reset-token';
import { ResetPasswordForm } from './reset-password-form';

type ResetLinkState =
  | { status: 'reading' }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'ready'; token: string }
  | { status: 'done' };

/**
 * Password reset with the emailed token. The token lives in the URL fragment (`#…`), which never
 * reaches a server; the page reads it once after hydration and drops it from the address bar, so
 * it does not linger in the history. A missing, malformed or dead token shows the same dead-link
 * state. A success does not sign the user in: they sign in with the new password themselves.
 */
export function ResetPasswordPage() {
  const t = useTranslations('auth.resetPassword');
  const [state, setState] = useState<ResetLinkState>({ status: 'reading' });
  // StrictMode runs the effect twice: the token is captured before the first strip, so the
  // second pass (with the fragment already gone) must not overwrite a successful read.
  const capturedRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (capturedRef.current !== undefined) return;
    const token = takeResetToken(window.location, window.history);
    capturedRef.current = token ?? null;
    setState(token ? { status: 'ready', token } : { status: 'missing' });
  }, []);

  if (state.status === 'reading') {
    return (
      <main className="flex min-h-[calc(100svh-4rem)] items-center justify-center bg-app p-4">
        <Spinner size="l" />
      </main>
    );
  }

  if (state.status === 'missing' || state.status === 'invalid') {
    return (
      <ResetPasswordCard title={t('invalid.title')} subtitle={t('invalid.subtitle')}>
        <Link2Off className="mx-auto size-10 text-fg-muted" aria-hidden />
        <p className="text-center">
          <Link href={routes.forgotPassword()} className="font-bold leading-6">
            {t('invalid.requestNew')}
          </Link>
        </p>
      </ResetPasswordCard>
    );
  }

  if (state.status === 'done') {
    return (
      <ResetPasswordCard title={t('success.title')} subtitle={t('success.subtitle')}>
        <CircleCheck
          className="mx-auto size-10 text-brand-primary dark:text-brand-text"
          aria-hidden
        />
        <p className="text-center">
          <Link href={routes.login()} className="font-bold leading-6">
            {t('success.signIn')}
          </Link>
        </p>
      </ResetPasswordCard>
    );
  }

  return (
    <ResetPasswordCard title={t('title')} subtitle={t('subtitle')}>
      <KeyRound className="mx-auto size-10 text-brand-primary dark:text-brand-text" aria-hidden />
      <ResetPasswordForm
        token={state.token}
        onSuccess={() => {
          setState({ status: 'done' });
        }}
        onInvalidLink={() => {
          setState({ status: 'invalid' });
        }}
      />
    </ResetPasswordCard>
  );
}

/** The auth card of the reset-password screens: logo, centred title and subtitle, content. */
function ResetPasswordCard({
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
