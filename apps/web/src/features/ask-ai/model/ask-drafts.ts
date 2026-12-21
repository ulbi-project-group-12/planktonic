import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';

/**
 * What the form holds, per workspace, outside the component: closing the panel unmounts it, and
 * neither the typed text nor a send that fails meanwhile may get lost.
 */
export interface AskDraft {
  text: string;
  /** The last question sent and not confirmed: a repeat of it keeps the id. */
  attempt: { question: string; clientRequestId: string } | null;
  sending: boolean;
  error: unknown;
}

const EMPTY: AskDraft = { text: '', attempt: null, sending: false, error: null };

const store = createStore<Record<string, AskDraft>>()(() => ({}));

// The text belongs to the signed-in session only (the same rule as the composer drafts).
let generation = getSessionGeneration();
sessionStore.subscribe((state, prevState) => {
  const sessionEnded = prevState.accessToken !== undefined && state.accessToken === undefined;
  if (sessionEnded || generation !== getSessionGeneration()) {
    generation = getSessionGeneration();
    resetAskDrafts();
  }
});

export function resetAskDrafts(): void {
  store.setState({}, true);
}

export function getAskDraft(workspaceSlug: string): AskDraft {
  return store.getState()[workspaceSlug] ?? EMPTY;
}

export function updateAskDraft(workspaceSlug: string, change: Partial<AskDraft>): void {
  store.setState({ [workspaceSlug]: { ...getAskDraft(workspaceSlug), ...change } });
}

export function useAskDraft(workspaceSlug: string): AskDraft {
  return useStore(store, (state) => state[workspaceSlug] ?? EMPTY);
}
