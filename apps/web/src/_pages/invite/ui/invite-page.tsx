'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useApiErrorText } from '@/shared/api';
import { PENDING_INVITE_EVENT, readPendingInvite } from '@/shared/config';
import { Alert, Skeleton } from '@/shared/ui';
import { InviteAcceptance } from './invite-acceptance';

type TokenState =
  { status: 'reading' } | { status: 'missing' } | { status: 'ready'; token: string };

/**
 * /invite — the "Join" screen (UL-220). The address carries no token (UL-477): the invite layout
 * has already moved it from the link's fragment into local storage, where it waited through the
 * sign-in or registration, so it is read here after hydration and sent only in request bodies.
 */
export function InvitePage() {
  const t = useTranslations('invite');
  const errorText = useApiErrorText();
  const [state, setState] = useState<TokenState>({ status: 'reading' });
  // Read after hydration (storage exists only in the browser; the layout stores the token in a
  // layout effect, which has run by now), and again whenever the layout captures another link
  // opened in this tab.
  const readRef = useRef(false);

  useEffect(() => {
    // StrictMode runs this twice; one read is enough.
    if (readRef.current) return;
    readRef.current = true;
    const token = readPendingInvite();
    setState(token ? { status: 'ready', token } : { status: 'missing' });
  }, []);

  useEffect(() => {
    function reread() {
      const token = readPendingInvite();
      setState(token ? { status: 'ready', token } : { status: 'missing' });
    }
    window.addEventListener(PENDING_INVITE_EVENT, reread);
    return () => {
      window.removeEventListener(PENDING_INVITE_EVENT, reread);
    };
  }, []);

  return (
    <main className="mx-auto flex min-h-svh max-w-lg flex-col justify-center gap-6 p-8">
      {state.status === 'reading' && (
        <div className="flex flex-col gap-4" role="status" aria-label={t('loading')}>
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-6 w-64" />
        </div>
      )}
      {state.status === 'missing' && (
        <Alert
          palette="danger"
          title={errorText(undefined, 'invite.not_found')}
          description={t('askForNew')}
        />
      )}
      {state.status === 'ready' && <InviteAcceptance key={state.token} token={state.token} />}
    </main>
  );
}
