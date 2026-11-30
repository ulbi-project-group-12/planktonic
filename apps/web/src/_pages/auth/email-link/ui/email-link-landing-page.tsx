'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link2Off } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Spinner } from '@/shared/ui';
import { useEmailLinkSignIn } from '../api/email-link';
import { destinationAfterSignIn } from '../model/after-sign-in';
import { classifyFailure, type EmailLinkFailure, retryText } from '../model/errors';
import { takeLinkToken } from '../model/link-token';
import { EmailLinkCard } from './email-link-card';

type LinkState =
  { status: 'reading' } | { status: 'missing' } | { status: 'ready'; token: string; next?: string };

/**
 * The page the emailed link opens. Opening it spends nothing: the token is sent only when the
 * person presses "Sign in", so a mail scanner that follows links cannot use it up.
 */
export function EmailLinkLandingPage() {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  const queryClient = useQueryClient();
  const signIn = useEmailLinkSignIn();
  const [link, setLink] = useState<LinkState>({ status: 'reading' });
  const [failure, setFailure] = useState<EmailLinkFailure>();
  const readRef = useRef(false);

  useEffect(() => {
    // StrictMode runs this twice; the first run already removed the fragment.
    if (readRef.current) return;
    readRef.current = true;
    // The fragment exists only in the browser, so it is read after hydration.
    const token = takeLinkToken(window.location, window.history);
    // `next` came from the letter; afterLogin follows it only when it is an address of this app.
    const next = new URLSearchParams(window.location.search).get('next') ?? undefined;
    setLink(token ? { status: 'ready', token, next } : { status: 'missing' });
  }, []);

  const requestNew = (
    <Button
      type="button"
      size="l"
      fullWidth
      onClick={() => {
        router.push(routes.emailLinkSignIn());
      }}
    >
      {t('emailLink.landing.requestNew')}
    </Button>
  );

  if (link.status === 'reading') {
    return (
      <EmailLinkCard title={t('emailLink.landing.title', { product: PRODUCT_DISPLAY_NAME })}>
        <div className="flex justify-center py-4">
          <Spinner />
        </div>
      </EmailLinkCard>
    );
  }

  if (link.status === 'missing' || failure?.kind === 'invalid') {
    return (
      <EmailLinkCard
        title={t('emailLink.landing.invalidTitle')}
        subtitle={
          link.status === 'missing'
            ? t('emailLink.landing.missingSubtitle')
            : t('emailLink.landing.invalidSubtitle')
        }
      >
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        {requestNew}
      </EmailLinkCard>
    );
  }

  const onSignIn = async () => {
    setFailure(undefined);
    try {
      await signIn.mutateAsync({ token: link.token });
      router.push(await destinationAfterSignIn(queryClient, link.next));
    } catch (error) {
      setFailure(classifyFailure(error));
    }
  };

  return (
    <EmailLinkCard
      title={t('emailLink.landing.title', { product: PRODUCT_DISPLAY_NAME })}
      subtitle={t('emailLink.landing.subtitle')}
    >
      {failure?.kind === 'rateLimited' ? (
        <Alert
          palette="warning"
          title={t('emailLink.landing.rateLimited')}
          description={retryText(t, failure.retryAfterSeconds)}
        />
      ) : failure?.kind === 'unavailable' ? (
        <Alert palette="warning" title={t('emailLink.unavailable')} />
      ) : failure ? (
        <Alert
          palette="danger"
          title={t('emailLink.landing.failed')}
          description={
            failure.kind === 'network'
              ? tCommon('errors.network')
              : apiErrorText({ code: 'server.internal' })
          }
        />
      ) : null}
      <Button
        type="button"
        size="l"
        fullWidth
        autoFocus
        loading={signIn.isPending || signIn.isSuccess}
        onClick={() => {
          void onSignIn();
        }}
        className="text-[15px] leading-6"
      >
        {t('emailLink.landing.submit')}
      </Button>
    </EmailLinkCard>
  );
}
