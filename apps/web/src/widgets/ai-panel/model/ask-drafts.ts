import { createStore, useStore } from 'zustand';
import type { RateLimitWait } from '@/entities/ai-request';
import { getSessionStamp, sessionStore, tokenSessionId } from '@/shared/api';
import { keepAnswerPreview } from './answer-preview';
import { claimStoredRequestIds, clearAllStoredRequestIds } from './stored-request';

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
  /** Set while the rate limit is the error: how long until the next question may go. */
  wait: RateLimitWait | null;
  /**
   * The catch-up on its way or refused. It is sent as a retry is, with its position
   * (`catchUpPosition`) in place of the id of a failed request.
   */
  catchUp: CatchUp | null;
  /** The failed request being asked again; `sending` is set with it. */
  retrying: string | null;
  /**
   * The `clientRequestId` of each retry not confirmed yet, by the id of the failed request: a
   * repeat after a lost answer keeps it, and two failed requests never share one.
   */
  retryKeys: Readonly<Record<string, string>>;
  /** Why the last retry was refused; apart from `error`, which is the form's. */
  retryError: { requestId: string; error: unknown } | null;
}

/** What to summarize: the messages of a channel after a position. */
export interface CatchUp {
  channelId: string;
  afterSeq: string;
}

export const catchUpPosition = ({ channelId, afterSeq }: CatchUp) => `${channelId}:${afterSeq}`;

const EMPTY: AskDraft = {
  text: '',
  attempt: null,
  sending: false,
  error: null,
  wait: null,
  catchUp: null,
  retrying: null,
  retryKeys: {},
  retryError: null,
};

const store = createStore<Record<string, AskDraft>>()(() => ({}));

// Everything the panel keeps outside the query cache belongs to the session it was made in: a
// token refresh keeps it, any end of the session drops it (the cache is dropped by the gate).
let session = getSessionStamp();
sessionStore.subscribe(() => {
  if (session !== getSessionStamp()) {
    session = getSessionStamp();
    resetAskDrafts();
    clearAllStoredRequestIds();
    keepAnswerPreview(null);
  }
  claimIds();
});

// The stamp starts anew with every page load, and a session can end on a page without the panel,
// where nobody listens. So the first look at the stored ids asks the token whose they are; after
// that the stamp decides, and a refresh into another session of the same user keeps them.
let areIdsOurs = false;
function claimIds(): void {
  const { accessToken } = sessionStore.getState();
  const sessionId = accessToken === undefined ? undefined : tokenSessionId(accessToken);
  if (sessionId === undefined) return;
  claimStoredRequestIds(sessionId, areIdsOurs);
  areIdsOurs = true;
}
claimIds();

export function resetAskDrafts(): void {
  store.setState({}, true);
}

/** Own entries only: `constructor` is a valid slug. */
function draftOf(drafts: Record<string, AskDraft>, workspaceSlug: string): AskDraft {
  return Object.hasOwn(drafts, workspaceSlug) ? (drafts[workspaceSlug] ?? EMPTY) : EMPTY;
}

export function getAskDraft(workspaceSlug: string): AskDraft {
  return draftOf(store.getState(), workspaceSlug);
}

export function updateAskDraft(workspaceSlug: string, change: Partial<AskDraft>): void {
  store.setState({ [workspaceSlug]: { ...getAskDraft(workspaceSlug), ...change } });
}

export function useAskDraft(workspaceSlug: string): AskDraft {
  return useStore(store, (state) => draftOf(state, workspaceSlug));
}
