'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isApiError, signInWithGoogle, useApiErrorText } from '@/shared/api';
import { cn, type RenderTwoFactorStep, useFinishSignIn, useTwoFactorStep } from '@/shared/lib';
import { Alert, Button, Link, Typography } from '@/shared/ui';
import { loadGoogleIdentity } from '../model/google-identity';
import { GOOGLE_NONCE_MAX_AGE_MS, getGoogleNonce, spendGoogleNonce } from '../model/google-nonce';

/** GIS renders a button of a fixed pixel width; the auth cards are 336 px wide inside. */
const DEFAULT_BUTTON_WIDTH = 336;

/**
 * Sign-in and sign-up with Google (UL-527) through Google Identity Services. The api hands out a
 * single-use nonce and the web client id; GIS renders Google's own button and calls back with an
 * ID token carrying that nonce; the api verifies it and answers like a password sign-in — a
 * session, or the second-factor challenge. Inside a `TwoFactorStepScope` the code form replaces
 * the whole card body; without one it replaces this block.
 *
 * Every attempt spends its nonce, so a failed one fetches a fresh nonce and re-initializes the
 * button; an unused nonce is swapped before the api forgets it. Without Google sign-in on the
 * server (503, no web client id) or with the script blocked, the block turns invisible but keeps
 * its place, so that nothing around it moves (UL-836): the other ways to sign in stay. A page that
 * knows the server has no Google sign-in does not render it at all. Any other failure to get a
 * nonce shows an error with a retry.
 */
export function GoogleSignIn({
  next,
  mode,
  renderTwoFactor,
}: {
  next?: string;
  mode: 'signin' | 'signup';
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
  const [attempt, setAttempt] = useState(0);
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [nonceFailed, setNonceFailed] = useState(false);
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
        const result = await signInWithGoogle(idToken);
        if (result.kind === 'two_factor_required') {
          if (scopeTwoFactorStep) scopeTwoFactorStep(result.ticket);
          else setLocalTicket(result.ticket);
          return;
        }
        await finishSignIn();
      } catch (caught) {
        setError(errorText(caught, 'auth.external_token_invalid'));
        // The nonce is spent: the next try needs a new one.
        setAttempt((value) => value + 1);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [errorText, finishSignIn, scopeTwoFactorStep],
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
        if (isApiError(caught) && caught.status === 503) {
          setAvailable(false);
        } else {
          setError(errorText(caught, 'auth.external_unavailable'));
          setNonceFailed(true);
        }
        return;
      }
      const clientId = config.webClientId;
      if (!clientId) {
        if (!effect.signal.aborted) setAvailable(false);
        return;
      }
      let gis;
      try {
        gis = await loadGoogleIdentity();
      } catch {
        // Blocked or offline: the other sign-in methods are there.
        if (!effect.signal.aborted) setAvailable(false);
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
          if (!response.credential) return;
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
      setNonceFailed(false);
      // Swap the nonce before the api forgets it, so a click after a long pause still works.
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
  }, [attempt, errorText, locale, mode, localTicket]);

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
      className={cn('flex w-full flex-col gap-3', !available && 'invisible')}
      aria-hidden={available ? undefined : true}
      aria-busy={busy}
    >
      {error ? <Alert palette="danger" title={t('google.failed')} description={error} /> : null}
      {nonceFailed ? (
        <Button
          variant="secondary"
          size="l"
          fullWidth
          onClick={() => {
            setError(undefined);
            setAttempt((value) => value + 1);
          }}
        >
          {tCommon('actions.retry')}
        </Button>
      ) : null}
      <div
        ref={containerRef}
        data-testid="google-sign-in"
        className={`flex min-h-10 w-full justify-center${busy ? ' pointer-events-none opacity-50' : ''}`}
        hidden={nonceFailed}
      />
      {/* Like the GitHub button, a Google sign-in creates the account when none matches: the
          click is the consent, named by this line. */}
      <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
        {t.rich('google.terms', {
          terms: (chunks) => (
            <Link
              href="https://policies.google.com/terms"
              target="_blank"
              rel="noopener noreferrer"
              variant="inline"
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
