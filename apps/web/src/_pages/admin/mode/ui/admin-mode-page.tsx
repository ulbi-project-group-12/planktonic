'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { TwoFactorRateLimitResponseSchema } from '@app/contracts';
import {
  getSessionStamp,
  getAdminModeQueryKey,
  hasApiStatus,
  isApiError,
  useAdminEnterMode,
  useApiErrorText,
} from '@/shared/api';
import { Alert, Button, Field, Input, Typography } from '@/shared/ui';

const MIN_NOTICE_MS = 20_000;

/**
 * The Admin Mode entry screen (UL-546, ADR-0007 §4): the admin's TOTP code opens the mode for
 * one hour. A wrong code is the api's 403 `auth.two_factor_invalid`; the api's 429 carries
 * `retryAfterSeconds` and locks the submit for that long. A success is written straight into the
 * mode probe cache, which flips AdminAccess from this screen to the admin chrome.
 */
export function AdminModePage() {
  const t = useTranslations('admin.mode');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const enter = useAdminEnterMode({
    mutation: {
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: async (result, _variables, sent) => {
        if (sent.session !== getSessionStamp()) return;
        // A probe that read `active:false` before the POST must not land after it.
        await queryClient.cancelQueries({ queryKey: getAdminModeQueryKey() });
        if (sent.session !== getSessionStamp()) return;
        queryClient.setQueryData(getAdminModeQueryKey(), result);
      },
    },
  });
  const [code, setCode] = useState('');
  const [submitError, setSubmitError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retryNotice, setRetryNotice] = useState<{ seconds: number }>();
  const [isRateLimited, setIsRateLimited] = useState(false);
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

  const onSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || isRateLimited || !code.trim()) return;
    setRetryNotice(undefined);
    setSubmitError(undefined);
    setBusy(true);
    const editsAtSubmit = editsRef.current;
    try {
      await enter.mutateAsync({ data: { code: code.trim() } });
    } catch (error) {
      if (hasApiStatus(error, 403)) {
        // A wrong or spent code; a still-typing user keeps no stale error (as two-factor does).
        if (editsRef.current === editsAtSubmit) {
          setSubmitError(apiErrorText(error, 'auth.two_factor_invalid'));
        }
        return;
      }
      if (isApiError(error) && error.status === 429) {
        const limit = TwoFactorRateLimitResponseSchema.safeParse(error.body);
        setIsRateLimited(true);
        setRetryNotice({
          // The api's whole wait (up to the 15-minute window): a shorter one only earns a 429.
          seconds: limit.success ? limit.data.retryAfterSeconds : 60,
        });
        return;
      }
      setSubmitError(isApiError(error) ? apiErrorText(error) : tCommon('errors.network'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-full w-full max-w-md flex-col justify-center gap-6 p-8">
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>
      <form method="post" onSubmit={onSubmit} noValidate className="flex w-full flex-col gap-5">
        {retryNotice ? (
          <Alert
            palette="warning"
            title={t('rateLimited')}
            description={
              retryNotice.seconds > 60
                ? t('retryInMinutes', { minutes: Math.ceil(retryNotice.seconds / 60) })
                : t('retryIn', { seconds: retryNotice.seconds })
            }
          />
        ) : submitError ? (
          <Alert palette="danger" title={t('failed')} description={submitError} />
        ) : null}
        <Field label={<span className="text-fg-secondary">{t('code')}</span>} hint={t('hint')}>
          <Input
            type="text"
            autoComplete="one-time-code"
            placeholder={t('placeholder')}
            aria-required
            autoFocus
            className="px-3.5"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              editsRef.current += 1;
              setSubmitError(undefined);
            }}
          />
        </Field>
        <Button
          type="submit"
          size="l"
          loading={busy}
          disabled={isRateLimited || !code.trim()}
          fullWidth
        >
          {t('submit')}
        </Button>
      </form>
    </main>
  );
}
