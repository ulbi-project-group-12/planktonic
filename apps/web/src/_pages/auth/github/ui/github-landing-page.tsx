'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link2Off } from 'lucide-react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { REGISTRATION_REFUSAL_CODES } from '@app/contracts';
import { useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { destinationAfterSignIn } from '@/shared/lib';
import { Button, Spinner } from '@/shared/ui';
import { TwoFactorSignInForm } from '@/features/two-factor-sign-in';
import { useGithubComplete } from '../api/github';
import { classifyFailure, type GithubFailure } from '../model/errors';
import { takeLandingFragment } from '../model/landing-fragment';
import { GithubCard } from './github-card';

type Fragment =
  | { status: 'reading' }
  | { status: 'missing' }
  | { status: 'error'; code: string }
  | { status: 'ticket'; ticket: string };

/**
 * The page the GitHub flow returns to (UL-160). Unlike the emailed link, the ticket is spent at
 * once: it lives two minutes, the person has just arrived from GitHub expecting the session, and
 * no mail scanner can have followed the redirect chain — it is bound to this browser by the
 * nonce cookie.
 */
export function GithubLandingPage({ next }: { next?: string } = {}) {
  const t = useTranslations('auth');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  const queryClient = useQueryClient();
  const complete = useGithubComplete();
  const [fragment, setFragment] = useState<Fragment>({ status: 'reading' });
  const [failure, setFailure] = useState<GithubFailure>();
  // An account with two-factor authentication: GitHub proved the identity, the code is next.
  const [twoFactor, setTwoFactor] = useState<{ ticket: string }>();
  const readRef = useRef(false);
  const spentRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isActive = () => mountedRef.current;

  useEffect(() => {
    // StrictMode runs this twice; the first run already removed the fragment.
    if (readRef.current) return;
    readRef.current = true;
    const taken = takeLandingFragment(window.location, window.history);
    if (taken.kind === 'ticket') setFragment({ status: 'ticket', ticket: taken.ticket });
    else if (taken.kind === 'error') setFragment({ status: 'error', code: taken.code });
    else setFragment({ status: 'missing' });
  }, []);

  useEffect(() => {
    if (fragment.status !== 'ticket' || spentRef.current) return;
    spentRef.current = true;
    const spend = async () => {
      try {
        const result = await complete.mutateAsync({ ticket: fragment.ticket });
        // A sign-out in another tab won the race: this tab has no session, so there is nothing
        // to go to — but an endless spinner is no answer either, so the page starts over.
        if (!isActive()) return;
        if (!result.accepted) {
          router.push(routes.login());
          return;
        }
        if (result.kind === 'two_factor_required') {
          setTwoFactor({ ticket: result.ticket });
          return;
        }
        const destination = await destinationAfterSignIn(queryClient, result.next);
        if (isActive()) router.push(destination);
      } catch (error) {
        if (isActive()) setFailure(classifyFailure(error));
      }
    };
    void spend();
    // Every dependency is stable across the spend (the router, the client) or guarded by
    // spentRef (the mutation object): the ticket is spent exactly once, however often this runs.
  }, [fragment, complete, queryClient, router]);

  const backToLogin = (
    <Button
      type="button"
      size="l"
      fullWidth
      onClick={() => {
        router.push(routes.login(next));
      }}
    >
      {t('github.landing.backToLogin')}
    </Button>
  );

  if (fragment.status === 'reading') {
    return (
      <GithubCard title={t('github.landing.title', { product: PRODUCT_DISPLAY_NAME })}>
        <div className="flex justify-center py-4">
          <Spinner />
        </div>
      </GithubCard>
    );
  }

  if (fragment.status === 'missing') {
    return (
      <GithubCard
        title={t('github.landing.missingTitle')}
        subtitle={t('github.landing.missingSubtitle')}
      >
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        {backToLogin}
      </GithubCard>
    );
  }

  if (fragment.status === 'error') {
    return (
      <GithubCard
        title={t('github.landing.failed')}
        subtitle={fragmentErrorText(t, apiErrorText, fragment.code)}
      >
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        {backToLogin}
      </GithubCard>
    );
  }

  if (twoFactor) {
    return (
      <GithubCard title={t('login.twoFactor.title')} subtitle={t('login.twoFactor.githubSubtitle')}>
        <TwoFactorSignInForm
          ticket={twoFactor.ticket}
          onSignedIn={async (signedIn) => {
            const destination = await destinationAfterSignIn(queryClient, signedIn.next);
            if (isActive()) router.push(destination);
          }}
          // The GitHub ticket is spent and the challenge lives five minutes: the way out is a
          // new sign-in.
          onBack={() => {
            router.push(routes.login(next));
          }}
          backLabel={t('login.twoFactor.backToOptions')}
        />
      </GithubCard>
    );
  }

  // The ticket is being spent. A failure ends the automatic flow and offers the way back.
  if (failure) {
    return (
      <GithubCard title={t('github.landing.failed')} subtitle={failureText(t, failure)}>
        <Link2Off className="mx-auto size-10 text-warning-hover dark:text-warning" aria-hidden />
        {backToLogin}
      </GithubCard>
    );
  }

  return (
    <GithubCard
      title={t('github.landing.title', { product: PRODUCT_DISPLAY_NAME })}
      subtitle={t('github.landing.subtitle')}
    >
      <div className="flex justify-center py-4">
        <Spinner />
      </div>
    </GithubCard>
  );
}

/** The text of an error the callback redirect carried in the fragment, by its code. */
function fragmentErrorText(
  t: ReturnType<typeof useTranslations<'auth'>>,
  apiErrorText: ReturnType<typeof useApiErrorText>,
  code: string,
): string {
  // No account was created (UL-962): the same words as after the registration form.
  if (REGISTRATION_REFUSAL_CODES.some((refusal) => refusal === code)) return apiErrorText({ code });
  type Key = Parameters<typeof t>[0];
  const keys: Record<string, Key> = {
    'auth.github_unavailable': 'github.landing.errors.unavailable',
    'auth.github_state_invalid': 'github.landing.errors.stateInvalid',
    'auth.github_upstream': 'github.landing.errors.upstream',
    'auth.github_no_verified_email': 'github.landing.errors.noVerifiedEmail',
    'auth.github_no_deliverable_email': 'github.landing.errors.noDeliverableEmail',
    'auth.github_cancelled': 'github.landing.errors.cancelled',
    'auth.github_unlinked': 'github.landing.errors.unlinked',
    'auth.github_email_unverified': 'github.landing.errors.emailUnverified',
    'auth.github_account_taken': 'github.landing.errors.accountTaken',
    'auth.github_email_ambiguous': 'github.landing.errors.emailAmbiguous',
    'auth.too_many_github_requests': 'github.landing.errors.tooMany',
    'auth.account_blocked': 'github.landing.errors.deactivated',
    // In this flow a 401-shaped code is the deactivated account of the identity matrix.
    'auth.unauthorized': 'github.landing.errors.deactivated',
  };
  const key = keys[code];
  if (key && t.has(key)) return t(key);
  return t('github.landing.errors.upstream');
}

function failureText(
  t: ReturnType<typeof useTranslations<'auth'>>,
  failure: GithubFailure,
): string {
  switch (failure.kind) {
    case 'ticketInvalid':
      return t('github.landing.errors.ticketInvalid');
    case 'rateLimited':
      return t('github.landing.errors.tooMany');
    case 'unavailable':
      return t('github.landing.errors.unavailable');
    case 'deactivated':
      return t('github.landing.errors.deactivated');
    case 'network':
      return t('github.landing.errors.network');
    default:
      return t('github.landing.errors.upstream');
  }
}
