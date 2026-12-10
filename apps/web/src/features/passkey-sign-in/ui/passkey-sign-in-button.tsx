'use client';

import { useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { KeyRound } from 'lucide-react';
import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { Button, Typography } from '@/shared/ui';
import { isPasskeyCancel, PasskeyStageError, passkeySignIn } from '../model/passkey-sign-in';

const subscribeNever = () => () => undefined;

/**
 * "Sign in with a passkey" (UL-531): the browser's passkey prompt, then the session. A closed
 * prompt only shows a quiet line; a refusal goes to `onError` for the form's alert. `onSettled`
 * lets the form start its autofill request again, which this ceremony replaced.
 */
export function PasskeySignInButton({
  onSignedIn,
  onError,
  onSettled,
}: {
  onSignedIn: () => void | Promise<void>;
  onError: (error: unknown) => void;
  onSettled?: () => void;
}) {
  const t = useTranslations('auth.login.passkey');
  // Known only in the browser: the server renders nothing, the client then decides.
  const supported = useSyncExternalStore(subscribeNever, browserSupportsWebAuthn, () => false);
  const [busy, setBusy] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const busyRef = useRef(false);

  if (!supported) return null;

  const signIn = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCancelled(false);
    let signedIn = false;
    try {
      signedIn = await passkeySignIn(false);
      if (signedIn) await onSignedIn();
    } catch (error) {
      const cause = error instanceof PasskeyStageError ? error.original : error;
      if (isPasskeyCancel(cause)) setCancelled(true);
      else onError(cause);
    } finally {
      busyRef.current = false;
      setBusy(false);
      if (!signedIn) onSettled?.();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant="secondary"
        size="l"
        fullWidth
        loading={busy}
        onClick={() => {
          void signIn();
        }}
      >
        <KeyRound className="size-5" aria-hidden />
        {t('button')}
      </Button>
      {cancelled ? (
        <Typography as="p" size="body-s" color="text-secondary" role="status">
          {t('cancelled')}
        </Typography>
      ) : null}
    </div>
  );
}
