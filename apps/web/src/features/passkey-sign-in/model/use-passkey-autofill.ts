'use client';

import { useEffect, useRef } from 'react';
import { browserSupportsWebAuthnAutofill, WebAuthnAbortService } from '@simplewebauthn/browser';
import { isPasskeyCancel, PasskeyStageError, passkeySignIn } from './passkey-sign-in';

/** The api keeps a challenge six minutes: the waiting request is renewed a little earlier. */
export const PASSKEY_AUTOFILL_RENEW_MS = 5 * 60 * 1000;

/**
 * Conditional UI (UL-531): while the login form is shown, the browser offers the account's
 * passkeys in the email field's suggestions (`autocomplete="username webauthn"`). The request
 * waits until a passkey is picked. It stops when `enabled` turns false (the passkey button's own
 * ceremony, the second-factor step) or the form goes away, and starts again when `enabled` turns
 * true. It is renewed before its challenge expires, also after the computer slept or the tab was
 * hidden, when timers do not run on time.
 */
export function usePasskeyAutofill({
  enabled,
  onSignedIn,
  onError,
}: {
  enabled: boolean;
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
    // Read through functions: TypeScript would keep the values narrowed across the awaits.
    const stopped = () => effect.signal.aborted;
    let renewalPending = false;
    const renewing = () => renewalPending;
    let ceremonyRunning = false;
    let deadline = Number.POSITIVE_INFINITY;
    let renewTimer: number | undefined;

    const renew = () => {
      if (!ceremonyRunning) return;
      renewalPending = true;
      WebAuthnAbortService.cancelCeremony();
    };
    // A timer stops while the computer sleeps: check the deadline when the page is back.
    const renewIfDue = () => {
      if (document.visibilityState === 'visible' && Date.now() >= deadline) renew();
    };

    const start = async (): Promise<void> => {
      if (!(await browserSupportsWebAuthnAutofill()) || stopped()) return;
      renewalPending = false;
      deadline = Date.now() + PASSKEY_AUTOFILL_RENEW_MS;
      window.clearTimeout(renewTimer);
      renewTimer = window.setTimeout(renew, PASSKEY_AUTOFILL_RENEW_MS);
      try {
        const accepted = await passkeySignIn({
          autofill: true,
          signal: effect.signal,
          onCeremony: (running) => {
            ceremonyRunning = running;
          },
        });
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

    document.addEventListener('visibilitychange', renewIfDue);
    window.addEventListener('focus', renewIfDue);
    window.addEventListener('pageshow', renewIfDue);
    void start();
    return () => {
      effect.abort();
      window.clearTimeout(renewTimer);
      document.removeEventListener('visibilitychange', renewIfDue);
      window.removeEventListener('focus', renewIfDue);
      window.removeEventListener('pageshow', renewIfDue);
      // Only our own ceremony: another one (the button's) must keep running.
      if (ceremonyRunning) WebAuthnAbortService.cancelCeremony();
    };
  }, [enabled]);
}
