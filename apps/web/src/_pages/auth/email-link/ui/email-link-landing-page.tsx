'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link2, Link2Off } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Spinner } from '@/shared/ui';
import { TwoFactorSignInForm } from '@/features/two-factor-sign-in';
import { useEmailLinkSignIn } from '../api/email-link';
import { destinationAfterSignIn } from '@/shared/lib/after-sign-in';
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
  const [twoFactor, setTwoFactor] = useState<{ ticket: string }>();
  const readRef = useRef(false);
  // Set once the session is accepted: the page is leaving.
  const [signedIn, setSignedIn] = useState(false);
  // Leaving the page (Back) while verify or the workspace list is in flight must not be undone by
  // a late navigation; the accepted session itself stays.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // A call, not a property read, so each check after an await reads the current value.
  const isActive = () => mountedRef.current;

  useEffect(() => {
    // StrictMode runs this twice; the first run already removed the fragment.
    if (readRef.current) return;
    readRef.current = true;
    // The fragment exists only in the browser, so it is read after hydration.
    const token = takeLinkToken(window.location, window.history);
    setLink(token ? { status: 'ready', token } : { status: 'missing' });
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

  const finishSignIn = async (next?: string) => {
    setSignedIn(true);
    const destination = await destinationAfterSignIn(queryClient, next);
    if (isActive()) router.push(destination);
  };

  const onSignIn = async () => {
    setFailure(undefined);
    try {
      // The return address (e.g. an invite) was kept by the api with the link, never put in it:
      // it can carry a secret, and link addresses reach access logs.
      const result = await signIn.mutateAsync({ token: link.token });
      // A sign-out in another tab won the race: this tab has no session, so nothing to go to.
      if (!result.accepted || !isActive()) return;
      if (result.kind === 'two_factor_required') {
        setTwoFactor({ ticket: result.ticket });
        return;
      }
      await finishSignIn(result.next);
    } catch (error) {
      if (isActive()) setFailure(classifyFailure(error));
    }
  };

  if (twoFactor) {
    return (
      <EmailLinkCard
        title={t('login.twoFactor.title')}
        subtitle={t('login.twoFactor.linkSubtitle')}
      >
        <TwoFactorSignInForm
          ticket={twoFactor.ticket}
          onSignedIn={(result) => finishSignIn(result.next)}
          // The link is spent and the challenge lives five minutes: the way out is a new letter.
          onBack={() => {
            router.push(routes.emailLinkSignIn());
          }}
          backLabel={t('login.twoFactor.requestNewEmail')}
        />
      </EmailLinkCard>
    );
  }

  return (
    <EmailLinkCard
      title={t('emailLink.landing.title', { product: PRODUCT_DISPLAY_NAME })}
      subtitle={t('emailLink.landing.subtitle')}
    >
      <Link2 className="mx-auto size-10 text-brand-primary dark:text-brand-text" aria-hidden />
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
        loading={signIn.isPending || signedIn}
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
