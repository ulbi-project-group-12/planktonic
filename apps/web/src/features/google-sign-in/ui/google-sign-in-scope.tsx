'use client';

import { useTranslations } from 'next-intl';
import { createContext, type ReactNode, use, useState } from 'react';
import { TwoFactorSignInForm } from '@/features/two-factor-sign-in';
import { useFinishSignIn } from '../model/use-finish-sign-in';

const TwoFactorStepContext = createContext<((ticket: string) => void) | null>(null);

/** The scope's handler for a second-factor ticket, or null outside a scope. */
export function useGoogleTwoFactorStep(): ((ticket: string) => void) | null {
  return use(TwoFactorStepContext);
}

/**
 * Wraps the sign-in methods of an auth card. When a Google sign-in needs the second factor, the
 * code form takes the place of everything inside — the password form, the other buttons — as
 * the password sign-in replaces its own form, so the card shows one form at a time. "Back"
 * brings the methods back; the Google button then gets a fresh nonce.
 */
export function GoogleSignInScope({ next, children }: { next?: string; children: ReactNode }) {
  const t = useTranslations('auth');
  const finishSignIn = useFinishSignIn(next);
  const [ticket, setTicket] = useState<string>();

  if (ticket) {
    return (
      <TwoFactorSignInForm
        ticket={ticket}
        onSignedIn={finishSignIn}
        onBack={() => {
          setTicket(undefined);
        }}
        backLabel={t('google.back')}
      />
    );
  }
  return <TwoFactorStepContext value={setTicket}>{children}</TwoFactorStepContext>;
}
