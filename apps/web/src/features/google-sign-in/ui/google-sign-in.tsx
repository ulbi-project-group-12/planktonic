'use client';

import type { RegistrationConsent } from '@app/contracts';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isApiError, signInWithGoogle, useApiErrorText } from '@/shared/api';
import { readPendingInvite } from '@/shared/config';
import { type RenderTwoFactorStep, useFinishSignIn, useTwoFactorStep } from '@/shared/lib';
import { Alert, Button, Link, Typography } from '@/shared/ui';
import { loadGoogleIdentity } from '../model/google-identity';
import { GOOGLE_NONCE_MAX_AGE_MS, getGoogleNonce, spendGoogleNonce } from '../model/google-nonce';

/** GIS renders a button of a fixed pixel width; the auth cards are 336 px wide inside. */
const DEFAULT_BUTTON_WIDTH = 336;
const PREP_BOX_CLASS =
  'flex h-10 w-full items-center gap-2 rounded-button border border-danger bg-danger-subtle px-2 text-danger';

/**
 * Sign-in and sign-up with Google (UL-527) through Google Identity Services. The api hands out a
 * single-use nonce and the web client id; GIS renders Google's own button and calls back with an
 * ID token carrying that nonce; the api verifies it and answers like a password sign-in — a
 * session, or the second-factor challenge. Inside a `TwoFactorStepScope` the code form replaces
 * the whole card body; without one it replaces this block.
 *
 * Every attempt spends its nonce, so a failed one fetches a fresh nonce and re-initializes the
 * button; an unused nonce is swapped before the api forgets it. The old button and a popup opened
 * from it work until then: a nonce is retired only by being spent. Only a server-offered provider
 * mounts (UL-749); nonce or script failures keep the button slot and offer Retry.
 */
export function GoogleSignIn({
  next,
  mode,
  consent,
  renderTwoFactor,
}: {
  next?: string;
  mode: 'signin' | 'signup';
  /** The legal texts the page asked to accept with this button; leave it out when it did not ask. */
  consent?: RegistrationConsent;
  /** The code form outside a `TwoFactorStepScope`; inside one the scope shows its own. */
  renderTwoFactor?: RenderTwoFactorStep;
}) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const apiErrorText = useApiErrorText();
  const finishSignIn = useFinishSignIn(next);
  const scopeTwoFactorStep = useTwoFactorStep();
  const containerRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const spentNoncesRef = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const [preparing, setPreparing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [prepError, setPrepError] = useState<string>();
  const [localTicket, setLocalTicket] = useState<string>();

  const errorText = useCallback(
    (caught: unknown, fallback: string) =>
      isApiError(caught) ? apiErrorText(caught, fallback) : tCommon('errors.network'),
    [apiErrorText, tCommon],
  );

  const submit = useCallback(
    async (idToken: string) => {
      // GIS can call back twice (a second click while the first answer is on its way); both would
      // carry the same nonce, and the second would undo the first one's session.
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setError(undefined);
      try {
        // A new account may need the invitation this browser keeps (UL-962).
        const inviteToken = readPendingInvite();
        const result = await signInWithGoogle({
          idToken,
          ...(consent ? { consent } : {}),
          ...(inviteToken ? { inviteToken } : {}),
        });
        if (result.kind === 'two_factor_required') {
          if (scopeTwoFactorStep) scopeTwoFactorStep(result.ticket);
          else setLocalTicket(result.ticket);
          return;
        }
        await finishSignIn();
      } catch (caught) {
        setError(errorText(caught, 'auth.external_token_invalid'));
        // The nonce is spent: a click on the old button could only be refused.
        containerRef.current?.replaceChildren();
        setPrepError(undefined);
        setPreparing(true);
        setAttempt((value) => value + 1);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [consent, errorText, finishSignIn, scopeTwoFactorStep],
  );

  // GIS keeps the callback it was initialized with; the ref lets it call the current `submit`
  // without re-initializing (and spending a nonce) whenever a dependency of `submit` changes.
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  }, [submit]);

  useEffect(() => {
    if (localTicket) return;
    const effect = new AbortController();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      let config;
      try {
        config = await getGoogleNonce();
      } catch (caught) {
        if (effect.signal.aborted) return;
        // The server offers Google (UL-749), so its failure here is temporary, not "unavailable".
        setPrepError(
          isApiError(caught) && caught.status >= 500
            ? t('google.scriptFailed')
            : errorText(caught, 'auth.external_unavailable'),
        );
        return;
      }
      const clientId = config.webClientId;
      if (!clientId) {
        spendGoogleNonce(config.nonce);
        if (!effect.signal.aborted) setPrepError(tCommon('errors.network'));
        return;
      }
      let gis;
      try {
        gis = await loadGoogleIdentity();
      } catch {
        if (!effect.signal.aborted) setPrepError(t('google.scriptFailed'));
        return;
      }
      const element = containerRef.current;
      if (effect.signal.aborted || !element) return;
      const nonce = config.nonce;
      gis.initialize({
        client_id: clientId,
        nonce,
        use_fedcm_for_button: true,
        callback: (response) => {
          // A popup may finish after the swap below: its nonce is good until it is spent.
          if (!response.credential || spentNoncesRef.current.has(nonce)) return;
          spentNoncesRef.current.add(nonce);
          spendGoogleNonce(nonce);
          void submitRef.current(response.credential);
        },
      });
      element.replaceChildren();
      gis.renderButton(element, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        shape: 'rectangular',
        text: mode === 'signup' ? 'signup_with' : 'signin_with',
        width: Math.min(400, element.offsetWidth || DEFAULT_BUTTON_WIDTH),
        locale,
      });
      setPrepError(undefined);
      setPreparing(false);
      // Swap the nonce before the api forgets it, so a click after a long pause still works.
      // The old button stays until the new one replaces it.
      expiry = setTimeout(
        () => {
          setAttempt((value) => value + 1);
        },
        Math.max(0, config.fetchedAt + GOOGLE_NONCE_MAX_AGE_MS - Date.now()),
      );
    })();
    return () => {
      effect.abort();
      clearTimeout(expiry);
    };
  }, [attempt, errorText, locale, mode, localTicket, t, tCommon]);

  const retryPreparation = () => {
    // Retry unmounts under the focus: keep the keyboard's place in this block.
    blockRef.current?.focus({ preventScroll: true });
    containerRef.current?.replaceChildren();
    setPrepError(undefined);
    setPreparing(true);
    setAttempt((value) => value + 1);
  };

  if (localTicket) {
    // Without a scope or `renderTwoFactor` there is no code form to show: a page bug.
    return (
      renderTwoFactor?.({
        ticket: localTicket,
        onSignedIn: finishSignIn,
        onBack: () => {
          setLocalTicket(undefined);
        },
        backLabel: t('login.twoFactor.backToOptions'),
      }) ?? null
    );
  }
  return (
    <div
      ref={blockRef}
      tabIndex={-1}
      className="flex w-full flex-col gap-3 outline-none"
      aria-busy={busy || (preparing && !prepError)}
    >
      {error ? <Alert palette="danger" title={t('google.failed')} description={error} /> : null}
      {prepError ? (
        <div role="alert" className={PREP_BOX_CLASS}>
          <span className="min-w-0 flex-1 line-clamp-2 text-caption leading-4">{prepError}</span>
          <Button variant="secondary" size="s" className="px-3" onClick={retryPreparation}>
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : null}
      <div
        ref={containerRef}
        data-testid="google-sign-in"
        className={`flex min-h-10 w-full justify-center${busy ? ' pointer-events-none opacity-50' : ''}`}
        hidden={prepError !== undefined}
      />
      {/* Google's own terms; the page names ours. */}
      <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
        {t.rich('google.terms', {
          terms: (chunks) => (
            <Link
              href="https://policies.google.com/terms"
              target="_blank"
              rel="noopener noreferrer"
              variant="external"
              className="text-body-xs"
            >
              {chunks}
            </Link>
          ),
        })}
      </Typography>
    </div>
  );
}
