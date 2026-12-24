'use client';

import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslations } from 'next-intl';
import { LoginRateLimitResponseSchema, TwoFactorRateLimitResponseSchema } from '@app/contracts';
import { completeTwoFactorSignIn, hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input } from '@/shared/ui';
import { TwoFactorRecoveryRequest } from './two-factor-recovery-request';

const MIN_NOTICE_MS = 20_000;

interface TwoFactorSignInFormProps {
  ticket: string;
  onSignedIn: (result: { next?: string }) => Promise<void> | void;
  onBack?: () => void;
  backLabel?: string;
}

/** The shared second step of sign-in: one ticket, one authenticator or recovery code. */
export function TwoFactorSignInForm({
  ticket,
  onSignedIn,
  onBack,
  backLabel,
}: TwoFactorSignInFormProps) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const completeTwoFactor = useMutation({
    mutationFn: ({ code }: { code: string }) => completeTwoFactorSignIn(ticket, code),
  });
  const [code, setCode] = useState('');
  const [submitError, setSubmitError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retryNotice, setRetryNotice] = useState<{ seconds: number }>();
  const [isRateLimited, setIsRateLimited] = useState(false);
  // Seconds until authenticator codes are accepted again: up to a day. It does not lock the form,
  // because a recovery code still signs in.
  const [codesLimitedFor, setCodesLimitedFor] = useState<number>();
  const codesLimitedMinutes = Math.ceil((codesLimitedFor ?? 0) / 60);
  const editsRef = useRef(0);

  useEffect(() => {
    if (!retryNotice) return;
    const waitMs = retryNotice.seconds * 1000;
    const unlock = window.setTimeout(() => {
      setIsRateLimited(false);
    }, waitMs);
    const dismiss = window.setTimeout(
      () => {
        setRetryNotice(undefined);
      },
      Math.max(MIN_NOTICE_MS, waitMs),
    );
    return () => {
      window.clearTimeout(unlock);
      window.clearTimeout(dismiss);
    };
  }, [retryNotice]);

  const clearSubmitError = () => {
    editsRef.current += 1;
    setSubmitError(undefined);
  };

  const onSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || isRateLimited || !code.trim()) return;
    setRetryNotice(undefined);
    setCodesLimitedFor(undefined);
    setSubmitError(undefined);
    setBusy(true);
    const editsAtSubmit = editsRef.current;
    try {
      const result = await completeTwoFactor.mutateAsync({ code: code.trim() });
      if (!result.accepted) return;
      await onSignedIn(result);
    } catch (error) {
      if (hasApiStatus(error, 401)) {
        if (editsRef.current === editsAtSubmit)
          setSubmitError(apiErrorText(error, 'auth.two_factor_invalid'));
        return;
      }
      if (isApiError(error) && error.status === 429) {
        const daily = TwoFactorRateLimitResponseSchema.safeParse(error.body);
        if (daily.success) {
          setCodesLimitedFor(daily.data.retryAfterSeconds);
          return;
        }
        const limit = LoginRateLimitResponseSchema.safeParse(error.body);
        setIsRateLimited(true);
        setRetryNotice({
          seconds: limit.success ? Math.min(60, limit.data.retryAfterSeconds) : 60,
        });
        return;
      }
      setSubmitError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form method="post" onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
      {retryNotice ? (
        <Alert
          palette="warning"
          title={isRateLimited ? t('login.form.rateLimited') : t('login.form.canRetry')}
          description={
            isRateLimited ? t('login.form.retryIn', { seconds: retryNotice.seconds }) : undefined
          }
        />
      ) : codesLimitedFor !== undefined ? (
        <Alert
          palette="warning"
          title={t('login.twoFactor.limited')}
          description={
            codesLimitedMinutes < 120
              ? t('login.twoFactor.limitedMinutes', { minutes: codesLimitedMinutes })
              : t('login.twoFactor.limitedHours', { hours: Math.ceil(codesLimitedMinutes / 60) })
          }
        />
      ) : submitError ? (
        <Alert palette="danger" title={t('login.form.failed')} description={submitError} />
      ) : null}
      <Field
        label={<span className="text-fg-secondary">{t('login.twoFactor.code')}</span>}
        hint={t('login.twoFactor.hint')}
      >
        <Input
          type="text"
          autoComplete="one-time-code"
          placeholder={t('login.twoFactor.placeholder')}
          aria-required
          autoFocus
          className="px-3.5"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            clearSubmitError();
          }}
        />
      </Field>
      <Button
        type="submit"
        size="l"
        loading={busy}
        disabled={isRateLimited || !code.trim()}
        fullWidth
        className="text-[15px] leading-6"
      >
        {t('login.twoFactor.submit')}
      </Button>
      <TwoFactorRecoveryRequest ticket={ticket} />
      {onBack && backLabel ? (
        <Button
          type="button"
          variant="secondary"
          size="m"
          fullWidth
          disabled={busy}
          onClick={onBack}
        >
          {backLabel}
        </Button>
      ) : null}
    </form>
  );
}
