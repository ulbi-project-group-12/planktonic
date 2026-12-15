'use client';

import { useMutation } from '@tanstack/react-query';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { TwoFactorRecoveryCancelResponse } from '@app/contracts';
import {
  authTwoFactorRecoveryCancel,
  hasApiStatus,
  isApiError,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, BrandMark, Button, Spinner, Typography } from '@/shared/ui';
import { buttonClassName } from '@/shared/ui/button';

type TokenState =
  { status: 'reading' } | { status: 'missing' } | { status: 'ready'; token: string };

function tokenFromFragment(hash: string): string | undefined {
  if (!hash.startsWith('#')) return undefined;
  const token = hash.slice(1);
  return token.length >= 32 ? token : undefined;
}

function subscribeFragment(onStoreChange: () => void): () => void {
  window.addEventListener('hashchange', onStoreChange);
  window.addEventListener('popstate', onStoreChange);
  return () => {
    window.removeEventListener('hashchange', onStoreChange);
    window.removeEventListener('popstate', onStoreChange);
  };
}
const readFragment = () => window.location.hash;
const readServerFragment = () => undefined;

interface CancelResultState {
  token: string;
  outcome?: TwoFactorRecoveryCancelResponse['outcome'];
  error?: string;
}

/** The cancellation page the recovery letter opens (UL-486). Nothing happens until the button. */
export function TwoFactorRecoveryCancelPage() {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  // The fragment exists only in the browser, so hydration first renders the server snapshot and
  // the client snapshot decides next. It stays in the address bar: a refresh before pressing the
  // button must not lose the only copy the person opened.
  const fragment = useSyncExternalStore(subscribeFragment, readFragment, readServerFragment);
  const link: TokenState =
    fragment === undefined
      ? { status: 'reading' }
      : (() => {
          const token = tokenFromFragment(fragment);
          return token ? { status: 'ready', token } : { status: 'missing' };
        })();
  const activeToken = link.status === 'ready' ? link.token : undefined;
  const [result, setResult] = useState<CancelResultState>();
  const current = activeToken && result?.token === activeToken ? result : undefined;
  const outcome = current?.outcome;
  const error = current?.error;
  const cancelRecovery = useMutation({
    mutationFn: (token: string) => authTwoFactorRecoveryCancel({ token }),
  });

  const card = (title: string, subtitle: string | undefined, children: ReactNode) => (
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

  const backToLogin = (
    <NextLink
      href={routes.login()}
      className={buttonClassName({ variant: 'secondary', size: 'l', fullWidth: true })}
    >
      {t('twoFactorRecoveryCancel.login')}
    </NextLink>
  );

  if (link.status === 'reading') {
    return card(
      t('twoFactorRecoveryCancel.title'),
      undefined,
      <div className="flex justify-center py-4">
        <Spinner />
      </div>,
    );
  }

  if (link.status === 'missing') {
    return card(
      t('twoFactorRecoveryCancel.missingTitle'),
      t('twoFactorRecoveryCancel.missingSubtitle'),
      <>
        <ShieldOff className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        {backToLogin}
      </>,
    );
  }

  if (outcome) {
    const superseded = outcome === 'superseded';
    return card(
      superseded
        ? t('twoFactorRecoveryCancel.supersededTitle')
        : t('twoFactorRecoveryCancel.cancelledTitle'),
      undefined,
      <>
        <ShieldCheck className="mx-auto size-10 text-success" aria-hidden />
        <Alert
          palette={superseded ? 'warning' : 'success'}
          title={
            superseded
              ? t('twoFactorRecoveryCancel.supersededAlert')
              : outcome === 'already_cancelled'
                ? t('twoFactorRecoveryCancel.alreadyCancelledAlert')
                : t('twoFactorRecoveryCancel.cancelledAlert')
          }
          description={superseded ? t('twoFactorRecoveryCancel.supersededDescription') : undefined}
        />
        {backToLogin}
      </>,
    );
  }

  return card(
    t('twoFactorRecoveryCancel.title'),
    t('twoFactorRecoveryCancel.subtitle'),
    <>
      {error ? (
        <Alert palette="danger" title={t('twoFactorRecoveryCancel.failed')} description={error} />
      ) : null}
      <Button
        type="button"
        size="l"
        fullWidth
        autoFocus
        loading={cancelRecovery.isPending && cancelRecovery.variables === link.token}
        onClick={() => {
          const token = link.token;
          setResult({ token });
          void cancelRecovery
            .mutateAsync(token)
            .then((response) => {
              if (tokenFromFragment(window.location.hash) !== token) return;
              setResult({ token, outcome: response.outcome });
            })
            .catch((cause: unknown) => {
              if (tokenFromFragment(window.location.hash) !== token) return;
              const message = hasApiStatus(cause, 409)
                ? apiErrorText(cause, 'auth.two_factor_recovery_completed')
                : isApiError(cause)
                  ? apiErrorText(cause)
                  : tCommon('errors.network');
              setResult({ token, error: message });
            });
        }}
      >
        {t('twoFactorRecoveryCancel.submit')}
      </Button>
      {backToLogin}
    </>,
  );
}
