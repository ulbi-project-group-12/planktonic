'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useStore } from 'zustand';
import {
  hasApiStatus,
  isApiError,
  restoreSession,
  sessionStore,
  useApiErrorText,
  useAuthMe,
} from '@/shared/api';
import {
  consumeVerificationContinuation,
  readVerificationContinuation,
  routes,
} from '@/shared/config';
import { Alert, Button, Link, Spinner, Typography } from '@/shared/ui';
import {
  DEFAULT_RESEND_AFTER_SECONDS,
  getRetryAfterSeconds,
  useResendVerification,
} from '../api/email-verification';
import { VerifyEmailCard } from './verify-email-card';

/**
 * The "confirm your email" screen: the address from the profile, a resend button that locks for
 * the pause the api reports (success carries `resendAfterSec`, a 429 carries `retryAfterSec`),
 * and a spam hint, so there is little reason to press again. Like the session gate it restores a
 * session silently after a reload; a guest (no session, or one the api no longer accepts) is asked
 * to sign in passwordlessly: the first mailbox proof revokes the access that existed before it.
 * The link is usually opened in another tab, so the profile is asked again whenever this tab
 * regains focus; after the proof the old session is a 401 and the sign-in button appears.
 */
export function ConfirmEmailCard() {
  const t = useTranslations('auth.verifyEmail');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  // The profile is asked only with a session, as in the login gate: without an access token the
  // answer is known to be a 401, and the default mock would answer with a profile anyway.
  const accessToken = useStore(sessionStore, (state) => state.accessToken);
  const restoreStatus = useStore(sessionStore, (state) => state.restoreStatus);
  const restoring =
    accessToken === undefined && (restoreStatus === 'idle' || restoreStatus === 'pending');
  const me = useAuthMe({
    query: { enabled: accessToken !== undefined, refetchOnWindowFocus: 'always' },
  });
  const resend = useResendVerification();
  const [waitSec, setWaitSec] = useState(0);
  const [submitError, setSubmitError] = useState<string>();
  // The moment the pause ends. The seconds on screen are derived from it, not counted down: a
  // background tab throttles or suspends timers, and a countdown would then outlast the pause.
  const unlockAtRef = useRef(0);
  const waiting = waitSec > 0;

  useEffect(() => {
    if (accessToken === undefined && restoreStatus === 'idle') void restoreSession();
  }, [accessToken, restoreStatus]);

  // A session that already sees a confirmed address (an email-link sign-in in another tab gave this
  // browser a new one) has nothing to confirm here: continue where the account was going.
  const confirmed = me.isSuccess && me.data.emailVerified;
  // StrictMode runs the mount effect twice: the first pass consumes the continuation, so without
  // the guard the second pass would read an empty one and replace the destination with the
  // default landing.
  const redirectRef = useRef(false);
  useEffect(() => {
    if (!confirmed || redirectRef.current) return;
    redirectRef.current = true;
    const destination = routes.afterLogin(readVerificationContinuation());
    consumeVerificationContinuation(destination);
    router.replace(destination);
  }, [confirmed, router]);

  const startWait = (seconds: number) => {
    unlockAtRef.current = Date.now() + seconds * 1000;
    setWaitSec(seconds);
  };

  useEffect(() => {
    if (!waiting) return;
    const sync = () => {
      setWaitSec(Math.max(0, Math.ceil((unlockAtRef.current - Date.now()) / 1000)));
    };
    const timer = setInterval(sync, 1000);
    // Coming back from the mail tab shows the real remainder at once, not on the next tick.
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [waiting]);

  const onResend = async () => {
    setSubmitError(undefined);
    try {
      const { resendAfterSeconds } = await resend.mutateAsync();
      startWait(resendAfterSeconds);
    } catch (error) {
      if (hasApiStatus(error, 429)) {
        // The client timer was bypassed (reload, another tab): take the server's wait.
        startWait(getRetryAfterSeconds(error) ?? DEFAULT_RESEND_AFTER_SECONDS);
        return;
      }
      setSubmitError(
        isApiError(error) ? apiErrorText({ code: 'server.internal' }) : tCommon('errors.network'),
      );
    }
  };

  const guest = !restoring && (accessToken === undefined || hasApiStatus(me.error, 401));

  return (
    <VerifyEmailCard
      title={t('confirm.title')}
      subtitle={
        guest
          ? t('confirm.guestSubtitle')
          : me.isSuccess
            ? t.rich('confirm.sentTo', {
                email: me.data.email,
                strong: (chunks) => <span className="font-bold">{chunks}</span>,
              })
            : undefined
      }
      footer={
        me.isSuccess && !guest ? (
          <>
            {t('confirm.alreadyConfirmed')}{' '}
            <Link
              href={routes.emailLinkSignIn(readVerificationContinuation())}
              className="font-bold"
            >
              {t('signIn')}
            </Link>
          </>
        ) : undefined
      }
    >
      {guest ? (
        <Button
          type="button"
          size="l"
          fullWidth
          onClick={() => {
            router.push(routes.emailLinkSignIn(readVerificationContinuation()));
          }}
        >
          {t('signIn')}
        </Button>
      ) : me.isPending || confirmed ? (
        <div className="flex justify-center py-4">
          <Spinner />
        </div>
      ) : me.isError ? (
        <Alert
          palette="danger"
          title={t('confirm.profileFailed')}
          description={tCommon('errors.network')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void me.refetch();
            },
          }}
        />
      ) : (
        <>
          {submitError ? (
            <Alert palette="danger" title={t('confirm.resendFailed')} description={submitError} />
          ) : null}
          <Button
            type="button"
            size="l"
            fullWidth
            loading={resend.isPending}
            disabled={waiting}
            onClick={() => {
              void onResend();
            }}
          >
            {t('confirm.resend')}
          </Button>
          <Typography as="p" size="body-s" color="text-secondary" className="text-center">
            {waiting ? t('confirm.waitSeconds', { seconds: waitSec }) : t('confirm.spamHint')}
          </Typography>
        </>
      )}
    </VerifyEmailCard>
  );
}
