'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  authGoogleNonce,
  getWorkspaceListQueryOptions,
  isApiError,
  signInWithGoogle,
  useApiErrorText,
} from '@/shared/api';
import { consumeVerificationContinuation, routes } from '@/shared/config';
import { Alert, Typography } from '@/shared/ui';
import { TwoFactorSignInForm } from '@/features/two-factor-sign-in';
import { loadGoogleIdentity } from '../model/google-identity';

/** GIS renders a button of a fixed pixel width; the auth cards are 336 px wide inside. */
const DEFAULT_BUTTON_WIDTH = 336;

/**
 * Sign-in and sign-up with Google (UL-527) through Google Identity Services. The api hands out a
 * single-use nonce and the web client id; GIS renders Google's own button and calls back with an
 * ID token carrying that nonce; the api verifies it and answers like a password sign-in — a
 * session, or the second-factor challenge, shown here with the shared code form.
 *
 * Every attempt spends its nonce, so a failed one fetches a fresh nonce and re-initializes the
 * button. Without Google sign-in on the server (503, no web client id) or with the script blocked,
 * the block renders nothing: the other ways to sign in stay.
 */
export function GoogleSignIn({ next, mode }: { next?: string; mode: 'signin' | 'signup' }) {
  const t = useTranslations('auth');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const router = useRouter();
  const queryClient = useQueryClient();
  const apiErrorText = useApiErrorText();
  const containerRef = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [twoFactorTicket, setTwoFactorTicket] = useState<string>();

  const finishSignIn = useCallback(async () => {
    // Answers cached for whoever used this tab before belong to another account.
    queryClient.removeQueries();
    const destination = routes.afterLogin(next);
    if (destination !== routes.workspaces()) {
      consumeVerificationContinuation(destination);
      router.push(destination);
      return;
    }
    const workspaces = await queryClient
      .query(getWorkspaceListQueryOptions())
      .catch(() => undefined);
    const fallback = workspaces?.length === 0 ? routes.workspaceCreate() : destination;
    consumeVerificationContinuation(fallback);
    router.push(fallback);
  }, [next, queryClient, router]);

  const submit = useCallback(
    async (idToken: string) => {
      setBusy(true);
      setError(undefined);
      try {
        const result = await signInWithGoogle(idToken);
        if (result.kind === 'two_factor_required') {
          setTwoFactorTicket(result.ticket);
          return;
        }
        await finishSignIn();
      } catch (caught) {
        setError(
          isApiError(caught)
            ? apiErrorText(caught, 'auth.external_token_invalid')
            : tCommon('errors.network'),
        );
        // The nonce is spent: the next try needs a new one.
        setAttempt((value) => value + 1);
      } finally {
        setBusy(false);
      }
    },
    [apiErrorText, finishSignIn, tCommon],
  );

  // GIS keeps the callback it was initialized with; the ref lets it call the current `submit`
  // without re-initializing (and spending a nonce) whenever a dependency of `submit` changes.
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  }, [submit]);

  useEffect(() => {
    if (twoFactorTicket) return;
    const effect = new AbortController();
    void (async () => {
      let config: { nonce: string; webClientId: string | null };
      try {
        config = await authGoogleNonce();
      } catch {
        if (!effect.signal.aborted) setAvailable(false);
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
        if (!effect.signal.aborted) setAvailable(false);
        return;
      }
      const element = containerRef.current;
      if (effect.signal.aborted || !element) return;
      gis.initialize({
        client_id: clientId,
        nonce: config.nonce,
        use_fedcm_for_button: true,
        callback: (response) => {
          if (response.credential) void submitRef.current(response.credential);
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
    })();
    return () => {
      effect.abort();
    };
  }, [attempt, locale, mode, twoFactorTicket]);

  if (twoFactorTicket) {
    return (
      <TwoFactorSignInForm
        ticket={twoFactorTicket}
        onSignedIn={finishSignIn}
        onBack={() => {
          setTwoFactorTicket(undefined);
          setAttempt((value) => value + 1);
        }}
        backLabel={t('google.back')}
      />
    );
  }
  if (!available) return null;
  return (
    <div className="flex w-full flex-col gap-3" aria-busy={busy}>
      {error ? <Alert palette="danger" title={t('google.failed')} description={error} /> : null}
      <div
        ref={containerRef}
        data-testid="google-sign-in"
        className="flex min-h-10 w-full justify-center"
      />
      {/* Like the GitHub button, a Google sign-in creates the account when none matches: the
          click is the consent, named by this line. */}
      <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
        {t('google.terms')}
      </Typography>
    </div>
  );
}
