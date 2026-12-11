'use client';

import { createContext, type ReactNode, use } from 'react';

/**
 * The second step of a sign-in, shared by the sign-in features (FSD: a feature does not import
 * another one). A sign-in that gets a second-factor ticket hands it to the surrounding
 * `TwoFactorStepScope` (two-factor-sign-in feature) through this context, or, used on its own,
 * renders the page's code form through a `RenderTwoFactorStep` slot.
 */
export interface TwoFactorStep {
  ticket: string;
  onSignedIn: () => void | Promise<void>;
  onBack: () => void;
  backLabel: string;
}

export type RenderTwoFactorStep = (step: TwoFactorStep) => ReactNode;

const TwoFactorStepContext = createContext<((ticket: string) => void) | null>(null);

export function TwoFactorStepProvider({
  onTicket,
  children,
}: {
  onTicket: (ticket: string) => void;
  children: ReactNode;
}) {
  return <TwoFactorStepContext value={onTicket}>{children}</TwoFactorStepContext>;
}

/** The scope's handler for a second-factor ticket, or null outside a scope. */
export function useTwoFactorStep(): ((ticket: string) => void) | null {
  return use(TwoFactorStepContext);
}
