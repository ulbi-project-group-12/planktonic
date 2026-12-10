'use client';

import { useEffect, useRef } from 'react';
import { browserSupportsWebAuthnAutofill, WebAuthnAbortService } from '@simplewebauthn/browser';
import { isPasskeyCancel, PasskeyStageError, passkeySignIn } from './passkey-sign-in';

/** The api keeps a challenge six minutes: the waiting request is renewed a little earlier. */
export const PASSKEY_AUTOFILL_RENEW_MS = 5 * 60 * 1000;

/**
 * Conditional UI (UL-531): while the login form is shown, the browser offers the account's
 * passkeys in the email field's suggestions (`autocomplete="username webauthn"`). The request
 * waits until a passkey is picked; it is cancelled when the form goes away and renewed before
 * its challenge expires. A ceremony started elsewhere (the passkey button) aborts it; a new `run`
 * value starts it again afterwards.
 */
export function usePasskeyAutofill({
  enabled,
  run,
  onSignedIn,
  onError,
}: {
  enabled: boolean;
  run: number;
  onSignedIn: () => void | Promise<void>;
  onError: (error: unknown) => void;
}) {
  const handlersRef = useRef({ onSignedIn, onError });
  useEffect(() => {
    handlersRef.current = { onSignedIn, onError };
  });

  useEffect(() => {
    if (!enabled) return;
    const effect = new AbortController();
    // Read through a function: TypeScript would keep the value narrowed across the awaits.
    const stopped = () => effect.signal.aborted;
    let renewTimer: number | undefined;
    let renewalPending = false;
    const renewing = () => renewalPending;

    const start = async (): Promise<void> => {
      if (!(await browserSupportsWebAuthnAutofill()) || stopped()) return;
      renewalPending = false;
      renewTimer = window.setTimeout(() => {
        renewalPending = true;
        WebAuthnAbortService.cancelCeremony();
      }, PASSKEY_AUTOFILL_RENEW_MS);
      try {
        const accepted = await passkeySignIn(true);
        window.clearTimeout(renewTimer);
        if (accepted && !stopped()) await handlersRef.current.onSignedIn();
      } catch (error) {
        window.clearTimeout(renewTimer);
        if (stopped()) return;
        const cause = error instanceof PasskeyStageError ? error.original : error;
        if (isPasskeyCancel(cause)) {
          // Our own renewal starts again; a ceremony that replaced this one does not.
          if (renewing()) void start();
          return;
        }
        // The person picked a passkey and the api refused it: say so and offer passkeys again.
        if (error instanceof PasskeyStageError && error.stage === 'sign_in') {
          handlersRef.current.onError(cause);
          void start();
        }
        // Options that could not be fetched: the button still works; nothing to show here.
      }
    };

    void start();
    return () => {
      effect.abort();
      window.clearTimeout(renewTimer);
      WebAuthnAbortService.cancelCeremony();
    };
  }, [enabled, run]);
}
