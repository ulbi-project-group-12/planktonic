'use client';

import { useTranslations } from 'next-intl';
import { createContext, type ReactNode, use, useState } from 'react';
import { useFinishSignIn } from '../model/use-finish-sign-in';

/**
 * What the second-factor form gets. The form itself comes from the page (FSD: a feature does not
 * import another feature), e.g. `(step) => <TwoFactorSignInForm {...step} />`.
 */
export interface GoogleTwoFactorStep {
  ticket: string;
  onSignedIn: () => void | Promise<void>;
  onBack: () => void;
  backLabel: string;
}

export type RenderGoogleTwoFactorStep = (step: GoogleTwoFactorStep) => ReactNode;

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
export function GoogleSignInScope({
  next,
  renderTwoFactor,
  children,
}: {
  next?: string;
  renderTwoFactor: RenderGoogleTwoFactorStep;
  children: ReactNode;
}) {
  const t = useTranslations('auth');
  const finishSignIn = useFinishSignIn(next);
  const [ticket, setTicket] = useState<string>();

  if (ticket) {
    return renderTwoFactor({
      ticket,
      onSignedIn: finishSignIn,
      onBack: () => {
        setTicket(undefined);
      },
      backLabel: t('google.back'),
    });
  }
  return <TwoFactorStepContext value={setTicket}>{children}</TwoFactorStepContext>;
}
