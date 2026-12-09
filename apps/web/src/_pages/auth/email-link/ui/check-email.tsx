'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { EMAIL_LINK_CODE_PATTERN } from '@app/contracts';
import { useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input } from '@/shared/ui';
import { TwoFactorSignInForm } from '@/features/two-factor-sign-in';
import { useEmailLinkSignIn, useRequestEmailLink } from '../api/email-link';
import { destinationAfterSignIn } from '@/shared/lib/after-sign-in';
import { linkNext } from '../model/link-next';
import { classifyFailure, type EmailLinkFailure, retryText } from '../model/errors';

/** A new letter can be asked for after this pause; the server's own limit stays the real one. */
const RESEND_PAUSE_SECONDS = 60;

export interface EmailLinkTwoFactorChallenge {
  ticket: string;
  next?: string;
}

/** "Check your email": the code field, a new letter after a pause, or another address. */
export function CheckEmail({
  email,
  next,
  twoFactor,
  onTwoFactor,
  onChangeEmail,
}: Readonly<{
  email: string;
  next?: string;
  twoFactor?: EmailLinkTwoFactorChallenge;
  onTwoFactor: (challenge: EmailLinkTwoFactorChallenge) => void;
  onChangeEmail: () => void;
}>) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const router = useRouter();
  const queryClient = useQueryClient();
  const signIn = useEmailLinkSignIn();
  const resend = useRequestEmailLink();
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string>();
  const [failure, setFailure] = useState<EmailLinkFailure>();
  const [resent, setResent] = useState(false);
  const [pause, setPause] = useState(RESEND_PAUSE_SECONDS);
  // Set once the session is accepted: the page is leaving, and the code is spent.
  const [signedIn, setSignedIn] = useState(false);
  // "Use a different email" unmounts this form: a sign-in that finishes afterwards keeps its
  // session (the person sent that code on purpose) but must not navigate away from the new form.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (pause <= 0) return;
    const tick = window.setTimeout(() => {
      setPause((seconds) => seconds - 1);
    }, 1000);
    return () => {
      window.clearTimeout(tick);
    };
  }, [pause]);

  const onSubmit = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    // Signed in already: the navigation is under way, and the code is spent.
    if (signIn.isPending || signedIn) return;
    setFailure(undefined);
    const value = code.trim();
    if (!EMAIL_LINK_CODE_PATTERN.test(value)) {
      setCodeError(t('emailLink.sent.codeInvalid'));
      return;
    }
    setCodeError(undefined);
    try {
      // The api returns the address the letter was requested from; `next` of this page is the same
      // request's, kept as a fallback.
      const result = await signIn.mutateAsync({ email, code: value });
      // A sign-out in another tab won the race: this tab has no session, so nothing to go to.
      if (!result.accepted) return;
      if (result.kind === 'two_factor_required') {
        // "Use a different email" unmounted this form meanwhile: a late challenge for the old
        // address must not replace the code step of the new one.
        if (!mountedRef.current) return;
        onTwoFactor({
          ticket: result.ticket,
          ...(next ? { next } : {}),
        });
        return;
      }
      await finishSignIn(result.next ?? next);
    } catch (error) {
      const kind = classifyFailure(error);
      if (kind.kind === 'invalid') setCodeError(t('emailLink.sent.codeRejected'));
      else setFailure(kind);
    }
  };

  const finishSignIn = async (returnTo?: string) => {
    setSignedIn(true);
    const destination = await destinationAfterSignIn(queryClient, returnTo);
    if (mountedRef.current) router.push(destination);
  };

  const onResend = async () => {
    setFailure(undefined);
    setResent(false);
    try {
      await resend.mutateAsync({ email, next: linkNext(next) });
      setResent(true);
      setCode('');
      setCodeError(undefined);
      setPause(RESEND_PAUSE_SECONDS);
    } catch (error) {
      setFailure(classifyFailure(error));
    }
  };

  const alert = (() => {
    if (failure?.kind === 'rateLimited') {
      return (
        <Alert
          palette="warning"
          title={t('emailLink.sent.rateLimited')}
          description={retryText(t, failure.retryAfterSeconds)}
        />
      );
    }
    if (failure?.kind === 'unavailable') {
      return <Alert palette="warning" title={t('emailLink.unavailable')} />;
    }
    if (failure) {
      return (
        <Alert
          palette="danger"
          title={t('emailLink.sent.failed')}
          description={
            failure.kind === 'network'
              ? tCommon('errors.network')
              : apiErrorText({ code: 'server.internal' })
          }
        />
      );
    }
    if (resent) return <Alert palette="success" title={t('emailLink.sent.resent')} />;
    return null;
  })();

  if (twoFactor) {
    return (
      <TwoFactorSignInForm
        ticket={twoFactor.ticket}
        onSignedIn={(result) => finishSignIn(result.next ?? twoFactor.next)}
        // The challenge lives five minutes and the code from the letter is spent: the way out is
        // a new letter, not this ticket again.
        onBack={onChangeEmail}
        backLabel={t('login.twoFactor.requestNewEmail')}
      />
    );
  }

  return (
    <div className="flex w-full flex-col gap-5">
      {alert}
      <form method="post" onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Field
          label={<span className="text-fg-secondary">{t('emailLink.sent.codeLabel')}</span>}
          error={codeError}
        >
          <Input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={6}
            placeholder="000000"
            aria-required
            autoFocus
            className="px-3.5 text-center font-mono text-[20px] tracking-[0.4em]"
            value={code}
            onChange={(event) => {
              setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
              setCodeError(undefined);
            }}
          />
        </Field>
        <Button
          type="submit"
          size="l"
          fullWidth
          loading={signIn.isPending || signedIn}
          className="text-[15px] leading-6"
        >
          {t('emailLink.sent.submit')}
        </Button>
      </form>
      <div className="flex flex-col items-center gap-2 text-center">
        <Button
          type="button"
          variant="subtle"
          size="m"
          disabled={pause > 0}
          loading={resend.isPending}
          onClick={() => {
            void onResend();
          }}
        >
          {pause > 0
            ? t('emailLink.sent.resendIn', { seconds: pause })
            : t('emailLink.sent.resend')}
        </Button>
        <Button type="button" variant="subtle" size="m" onClick={onChangeEmail}>
          {t('emailLink.sent.otherEmail')}
        </Button>
        <p className="text-body-xs leading-5 text-fg-muted">{t('emailLink.sent.spamHint')}</p>
      </div>
    </div>
  );
}
