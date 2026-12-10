'use client';

import { useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { KeyRound } from 'lucide-react';
import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { Button, Typography } from '@/shared/ui';
import {
  isPasskeyCancel,
  type PasskeyStage,
  PasskeyStageError,
  passkeySignIn,
} from '../model/passkey-sign-in';

const subscribeNever = () => () => undefined;

/**
 * "Sign in with a passkey" (UL-531): the browser's passkey prompt, then the session. A closed
 * prompt only shows a quiet line; a failure goes to `onError` with its stage for the form's alert.
 * `onStart` and `onSettled` let the form pause its autofill request, which this ceremony would
 * otherwise race with (one WebAuthn ceremony at a time).
 */
export function PasskeySignInButton({
  onSignedIn,
  onError,
  onStart,
  onSettled,
}: {
  onSignedIn: () => void | Promise<void>;
  onError: (error: unknown, stage: PasskeyStage | undefined) => void;
  onStart?: () => void;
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
    onStart?.();
    let signedIn = false;
    try {
      signedIn = await passkeySignIn({ autofill: false });
    } catch (error) {
      const stage = error instanceof PasskeyStageError ? error.stage : undefined;
      const cause = error instanceof PasskeyStageError ? error.original : error;
      if (isPasskeyCancel(cause)) setCancelled(true);
      else onError(cause, stage);
    } finally {
      busyRef.current = false;
      setBusy(false);
      if (!signedIn) onSettled?.();
    }
    // Outside the try: a failure while leaving the page is not a failed sign-in.
    if (signedIn) await onSignedIn();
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
      {/* Mounted all the time: a live region added together with its text is often not read. */}
      <Typography as="p" size="body-s" color="text-secondary" role="status">
        {cancelled ? t('cancelled') : ''}
      </Typography>
    </div>
  );
}
