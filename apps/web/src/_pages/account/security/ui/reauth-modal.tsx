'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Mail } from 'lucide-react';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Spinner, Typography } from '@/shared/ui';
import { useReauthenticate, useReauthStatus, useSendReauthCode } from '../api/two-factor';

const CODE_PATTERN = /^\d{6}$/;

/**
 * "Confirm it is you" (UL-484): a sensitive step answered `auth.reauth_required`, so the session
 * proves its owner again and the caller repeats the step. An account with a password types it;
 * a passwordless account (email link, GitHub, Google, Apple) gets a 6-digit code by mail.
 */
export function ReauthModal({
  isShown,
  onClose,
  onConfirmed,
}: {
  isShown: boolean;
  onClose: () => void;
  /** The session re-authenticated: the caller repeats the refused request. */
  onConfirmed: () => void;
}) {
  const t = useTranslations('account.security.reauth');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const status = useReauthStatus(isShown);
  const sendCode = useSendReauthCode();
  const reauthenticate = useReauthenticate();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState<string>();
  // Bumped on close: an answer that arrives after Cancel belongs to an abandoned attempt and must
  // neither repeat the refused step nor touch the closed form.
  const attemptRef = useRef(0);

  const method = status.data?.method;
  const apiText = (cause: unknown, fallback: string) =>
    isApiError(cause) ? apiErrorText(cause, fallback) : tCommon('errors.network');
  const close = () => {
    attemptRef.current += 1;
    setPassword('');
    setCode('');
    setCodeSent(false);
    setError(undefined);
    onClose();
  };
  const canSubmit =
    !reauthenticate.isPending &&
    (method === 'password' ? password.length > 0 : codeSent && CODE_PATTERN.test(code.trim()));

  const requestCode = async () => {
    const current = attemptRef.current;
    setError(undefined);
    try {
      await sendCode.mutateAsync();
      if (current === attemptRef.current) setCodeSent(true);
    } catch (cause) {
      if (current === attemptRef.current) setError(apiText(cause, 'auth.too_many_reauth_codes'));
    }
  };
  const submit = async () => {
    if (!canSubmit) return;
    const current = attemptRef.current;
    setError(undefined);
    try {
      await reauthenticate.mutateAsync(
        method === 'password' ? { password } : { code: code.trim() },
      );
      if (current !== attemptRef.current) return;
      setPassword('');
      setCode('');
      setCodeSent(false);
      onConfirmed();
    } catch (cause) {
      if (current === attemptRef.current) setError(apiText(cause, 'auth.reauth_invalid'));
    }
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      title={t('title')}
      size="s"
      secondaryAction={{ label: tCommon('actions.cancel'), onClick: close }}
      primaryAction={{
        label: t('submit'),
        disabled: !canSubmit,
        onClick: () => {
          void submit();
        },
      }}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {error ? <Alert palette="danger" title={t('failed')} description={error} /> : null}
        {status.isPending ? (
          <div className="flex justify-center py-4">
            <Spinner />
          </div>
        ) : null}
        {status.isError ? (
          <Alert
            palette="danger"
            title={t('failed')}
            description={apiText(status.error, 'server.internal')}
          />
        ) : null}

        {method === 'password' ? (
          <>
            <Typography as="p" size="body-s" color="text-secondary">
              {t('passwordBody')}
            </Typography>
            <Field label={t('password')}>
              <Input
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setError(undefined);
                }}
              />
            </Field>
          </>
        ) : null}

        {method === 'email_code' ? (
          <>
            <Typography as="p" size="body-s" color="text-secondary">
              {codeSent ? t('codeSentBody') : t('emailBody')}
            </Typography>
            {codeSent ? (
              <Field label={t('code')} hint={t('codeHint')}>
                <Input
                  value={code}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  autoFocus
                  onChange={(event) => {
                    setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                    setError(undefined);
                  }}
                />
              </Field>
            ) : null}
            <Button
              type="button"
              variant={codeSent ? 'subtle' : 'secondary'}
              loading={sendCode.isPending}
              onClick={() => void requestCode()}
            >
              <Mail aria-hidden />
              {codeSent ? t('resendCode') : t('sendCode')}
            </Button>
          </>
        ) : null}
      </form>
    </Modal>
  );
}
