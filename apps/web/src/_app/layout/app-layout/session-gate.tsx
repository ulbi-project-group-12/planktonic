'use client';

import { useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { ProfileLocaleSync } from '@/features/locale-switch';
import { clearPendingTaskEdits } from '@/entities/task';
import { isAccessRefusal, restoreSession, sessionStore, useAuthMe } from '@/shared/api';
import { routes, saveVerificationContinuation } from '@/shared/config';
import { Alert, Spinner } from '@/shared/ui';

/**
 * Guards the pages behind the login (UL-140). The access token lives only in this tab's memory,
 * so the server and a proxy cannot see it: the check has to run in a client component. A guest,
 * or a visitor whose refresh credentials were rejected, goes to the login screen with the address
 * to come back to. The shell inside shows who is signed in (the header's user menu). A page reload
 * loses the in-memory token, so the gate restores the session with a silent refresh (UL-217).
 */
/**
 * The address to come back to after signing in. The invite page's fragment is its token
 * (UL-477): the invite layout strips it first, and this never copies one into a `next` even if
 * it reappears.
 */
function returnAddress(pathname: string): string {
  const hash = pathname === routes.invite() ? '' : window.location.hash;
  return `${pathname}${window.location.search}${hash}`;
}

export function SessionGate({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('layout.sessionGate');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const accessToken = useStore(sessionStore, (state) => state.accessToken);
  const restoreStatus = useStore(sessionStore, (state) => state.restoreStatus);
  const me = useAuthMe({
    query: { enabled: accessToken !== undefined && restoreStatus !== 'pending' },
  });
  const guest = accessToken === undefined;
  const redirectedRef = useRef(false);

  useEffect(() => {
    if (accessToken === undefined && restoreStatus === 'idle') {
      void restoreSession();
    }
  }, [accessToken, restoreStatus]);

  const unverified = me.data?.emailVerified === false;

  useEffect(() => {
    if (!unverified) return;
    saveVerificationContinuation(returnAddress(pathname));
    router.replace(routes.verifyEmail());
  }, [unverified, pathname, router]);

  useEffect(() => {
    if (!guest || restoreStatus !== 'done' || redirectedRef.current) return;
    redirectedRef.current = true;
    // Leaving with the sign-out button needs no address to come back to.
    const { signedOut } = sessionStore.getState();
    sessionStore.setState({ accessToken: undefined, signedOut: false });
    // Cached answers belong to the account that just lost access, and so do its unsent task
    // edits: the client outlives the session (UL-817).
    clearPendingTaskEdits(queryClient);
    queryClient.clear();
    router.replace(signedOut ? routes.login() : routes.login(returnAddress(pathname)));
  }, [guest, pathname, queryClient, restoreStatus, router]);

  if (restoreStatus === 'error') {
    return (
      <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center p-8">
        <Alert
          palette="danger"
          title={t('restoreFailed')}
          description={tCommon('errors.network')}
          action={{ label: tCommon('actions.retry'), onClick: () => void restoreSession() }}
        />
      </main>
    );
  }

  if (restoreStatus === 'pending' || guest || me.isPending || unverified) {
    return (
      <main className="flex min-h-svh items-center justify-center">
        <Spinner size="l" />
      </main>
    );
  }

  // A failed read in the background keeps the page and the text typed there (UL-940); a refusal
  // closes it.
  if (me.isError && (me.data === undefined || isAccessRefusal(me.error))) {
    return (
      <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center p-8">
        <Alert
          palette="danger"
          title={t('profileFailed')}
          description={tCommon('errors.network')}
          action={{ label: tCommon('actions.retry'), onClick: () => void me.refetch() }}
        />
      </main>
    );
  }

  return (
    <>
      <ProfileLocaleSync locale={me.data.locale} />
      {children}
    </>
  );
}
