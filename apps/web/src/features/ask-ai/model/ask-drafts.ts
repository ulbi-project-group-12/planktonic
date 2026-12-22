import { createStore, useStore } from 'zustand';
import { getSessionStamp, sessionStore } from '@/shared/api';
import { clearAllStoredRequestIds } from './stored-request';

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
  /** When the rate limit lets the next question through, in ms since the epoch. */
  retryAt: number | null;
}

const EMPTY: AskDraft = { text: '', attempt: null, sending: false, error: null, retryAt: null };

const store = createStore<Record<string, AskDraft>>()(() => ({}));

// Everything the panel keeps outside the query cache belongs to the session it was made in: a
// token refresh keeps it, any end of the session drops it (the cache is dropped by the gate).
let session = getSessionStamp();
sessionStore.subscribe(() => {
  if (session === getSessionStamp()) return;
  session = getSessionStamp();
  resetAskDrafts();
  clearAllStoredRequestIds();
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
