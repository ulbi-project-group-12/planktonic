'use client';

import type { RegistrationConsent } from '@app/contracts';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isApiError, signInWithApple, useApiErrorText } from '@/shared/api';
import { readPendingInvite } from '@/shared/config';
import {
  type FetchedNonce,
  type RenderTwoFactorStep,
  SIGN_IN_NONCE_MAX_AGE_MS,
  useFinishSignIn,
  useTwoFactorStep,
} from '@/shared/lib';
import { Alert, Button, Link, Typography } from '@/shared/ui';
import {
  type AppleAuth,
  type AppleSignInSuccess,
  isAppleSignInCancel,
  loadAppleAuth,
} from '../model/apple-js';
import { getAppleNonce, spendAppleNonce } from '../model/apple-nonce';

interface Ready {
  auth: AppleAuth;
  nonce: FetchedNonce<{ nonce: string; webClientId: string | null; webRedirectUri: string | null }>;
}

const NAME_PART_MAX_LENGTH = 100;
const PREP_BOX_CLASS =
  'flex h-10 w-full items-center gap-2 rounded-button border border-danger bg-danger-subtle px-2 text-danger desktop-s:h-11';

/**
 * Apple answers the popup by `postMessage` from the return URL's origin: on any other origin
 * (www vs apex, a preview host, localhost against a configured api) the answer never arrives and
 * the button would look broken, so it is not offered there.
 */
function sameOrigin(url: string): boolean {
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * The name Apple shared on this page, kept for a retry: Apple sends it on the first authorization
 * only, so a failed first call to the api would otherwise create the account without it.
 */
let rememberedName: ReturnType<typeof sharedName>;

/** Tests only. */
export function forgetAppleSharedName() {
  rememberedName = undefined;
}

/** Apple's mark for the button (Sign in with Apple HIG: the logo with the label, black style). */
function AppleLogo() {
  return (
    <svg viewBox="0 0 17 20" aria-hidden className="size-4 fill-current">
      <path d="M13.9 10.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9-1.7 0-3.3 1-4.2 2.6-1.8 3.1-.5 7.8 1.3 10.3.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8 1.6 0 2 .8 3.4.8 1.4 0 2.3-1.3 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9 0 0-2.7-1-2.7-4.2zM11.4 3c.7-.9 1.2-2 1-3.2-1 0-2.3.7-3 1.6-.7.8-1.2 2-1.1 3.1 1.2.1 2.3-.6 3.1-1.5z" />
    </svg>
  );
}

/** The name parts Apple shared, trimmed; absent parts are left out, as the api's contract wants. */
function sharedName(user: AppleSignInSuccess['user']) {
  // The api takes at most 100 characters a part.
  const givenName = user?.name?.firstName?.trim().slice(0, NAME_PART_MAX_LENGTH).trim();
  const familyName = user?.name?.lastName?.trim().slice(0, NAME_PART_MAX_LENGTH).trim();
  if (!givenName && !familyName) return undefined;
  return {
    ...(givenName ? { givenName } : {}),
    ...(familyName ? { familyName } : {}),
  };
}

/**
 * Sign in and sign up with Apple (UL-523) through Sign in with Apple JS in a popup. The api hands
 * out a single-use nonce with the Services ID and its return URL; a click initializes Apple's
 * script with them and opens the popup, which answers with the identity token and the
 * authorization code; the api verifies both and answers like a password sign-in — a session, or
 * the second-factor challenge (inside a `TwoFactorStepScope` the code form replaces the card body).
 *
 * The nonce and the script are ready before the click, so the popup opens in the click itself
 * and is not blocked. A closed popup spends nothing; a completed one spends the nonce. Only a
 * server-offered provider on this origin mounts (UL-749); nonce or script failures keep the
 * button slot and show an error with Retry instead of turning invisible.
 */
export function AppleSignIn({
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
  const blockRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState<Ready>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [prepError, setPrepError] = useState<string>();
  const [localTicket, setLocalTicket] = useState<string>();

  const errorText = useCallback(
    (caught: unknown, fallback: string) =>
      isApiError(caught) ? apiErrorText(caught, fallback) : tCommon('errors.network'),
    [apiErrorText, tCommon],
  );

  useEffect(() => {
    if (localTicket) return;
    const effect = new AbortController();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      let nonce;
      try {
        nonce = await getAppleNonce();
      } catch (caught) {
        if (effect.signal.aborted) return;
        // The server offers Apple (UL-749), so its failure here is temporary, not "unavailable".
        setPrepError(
          isApiError(caught) && caught.status >= 500
            ? t('apple.scriptFailed')
            : errorText(caught, 'auth.external_unavailable'),
        );
        return;
      }
      if (!nonce.webClientId || !nonce.webRedirectUri || !sameOrigin(nonce.webRedirectUri)) {
        spendAppleNonce(nonce.nonce);
        if (!effect.signal.aborted) setPrepError(tCommon('errors.network'));
        return;
      }
      let auth;
      try {
        auth = await loadAppleAuth(locale);
      } catch {
        if (!effect.signal.aborted) setPrepError(t('apple.scriptFailed'));
        return;
      }
      if (effect.signal.aborted) return;
      setReady({ auth, nonce });
      setPrepError(undefined);
      // Swap the nonce before the api forgets it, so a click after a long pause still works.
      expiry = setTimeout(
        () => {
          setReady(undefined);
          setAttempt((value) => value + 1);
        },
        Math.max(0, nonce.fetchedAt + SIGN_IN_NONCE_MAX_AGE_MS - Date.now()),
      );
    })();
    return () => {
      effect.abort();
      clearTimeout(expiry);
    };
  }, [attempt, errorText, locale, localTicket, t, tCommon]);

  const signIn = async () => {
    if (!ready || busyRef.current) return;
    const { auth, nonce } = ready;
    if (!nonce.webClientId || !nonce.webRedirectUri) return;
    // A tab that slept past the timer still holds an expired nonce: fetch a fresh one first rather
    // than make the person finish Apple's popup for a refusal.
    if (Date.now() - nonce.fetchedAt >= SIGN_IN_NONCE_MAX_AGE_MS) {
      setReady(undefined);
      setAttempt((value) => value + 1);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      let answer: AppleSignInSuccess;
      try {
        // Synchronously inside the click, so the browser lets the popup open.
        auth.init({
          clientId: nonce.webClientId,
          scope: 'name email',
          redirectURI: nonce.webRedirectUri,
          nonce: nonce.nonce,
          usePopup: true,
        });
        answer = await auth.signIn();
      } catch (caught) {
        // A closed popup is a change of mind, not a failure; the nonce was never used.
        if (!isAppleSignInCancel(caught)) setError(t('apple.popupFailed'));
        return;
      }
      spendAppleNonce(nonce.nonce);
      // Never offer the spent nonce again: the button waits for the next one.
      setReady(undefined);
      try {
        const name = sharedName(answer.user) ?? rememberedName;
        rememberedName = name;
        // A new account may need the invitation this browser keeps (UL-962).
        const inviteToken = readPendingInvite();
        const result = await signInWithApple({
          identityToken: answer.authorization.id_token,
          authorizationCode: answer.authorization.code,
          ...(name ? { name } : {}),
          ...(consent ? { consent } : {}),
          ...(inviteToken ? { inviteToken } : {}),
        });
        // The api has the account now; the name is not needed again.
        rememberedName = undefined;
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
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const retryPreparation = () => {
    // Retry unmounts under the focus: keep the keyboard's place in this block.
    blockRef.current?.focus({ preventScroll: true });
    setPrepError(undefined);
    setReady(undefined);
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
    <div ref={blockRef} tabIndex={-1} className="flex w-full flex-col gap-3 outline-none">
      {error ? <Alert palette="danger" title={t('apple.failed')} description={error} /> : null}
      {prepError ? (
        <div role="alert" className={PREP_BOX_CLASS}>
          <span className="min-w-0 flex-1 line-clamp-2 text-caption leading-4">{prepError}</span>
          <Button variant="secondary" size="s" className="px-3" onClick={retryPreparation}>
            {tCommon('actions.retry')}
          </Button>
        </div>
      ) : (
        <Button
          variant="secondary"
          size="l"
          fullWidth
          loading={busy}
          disabled={!ready}
          onClick={() => void signIn()}
          className="border-black bg-black text-[15px] leading-6 text-white hover:bg-black/85 hover:text-white"
        >
          <AppleLogo />
          {mode === 'signup' ? t('apple.signUp') : t('apple.signIn')}
        </Button>
      )}
      {/* Apple's own terms; the page names ours. */}
      <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
        {t.rich('apple.terms', {
          terms: (chunks) => (
            <Link
              href="https://www.apple.com/legal/internet-services/icloud/"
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
