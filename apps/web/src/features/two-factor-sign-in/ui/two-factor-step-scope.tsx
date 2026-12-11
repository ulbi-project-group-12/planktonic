'use client';

import { useTranslations } from 'next-intl';
import { type ReactNode, useState } from 'react';
import { TwoFactorStepProvider, useFinishSignIn } from '@/shared/lib';
import { TwoFactorSignInForm } from './two-factor-sign-in-form';

/**
 * Wraps the sign-in methods of an auth card. When an external sign-in (Google, Apple) needs the
 * second factor, the code form takes the place of everything inside — the password form, the
 * other buttons — as the password sign-in replaces its own form, so the card shows one form at a
 * time. "Back" brings the methods back; their buttons then get fresh nonces.
 */
export function TwoFactorStepScope({ next, children }: { next?: string; children: ReactNode }) {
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
        backLabel={t('login.twoFactor.backToOptions')}
      />
    );
  }
  return <TwoFactorStepProvider onTicket={setTicket}>{children}</TwoFactorStepProvider>;
}
