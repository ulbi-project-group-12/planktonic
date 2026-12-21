import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';

/**
 * The saved answer as the form saw it: its message and version, `null` when there was none. The
 * message counts too, because a new answer starts at the same version as a deleted one.
 */
export type AnswerBase = { messageId: string; version: number } | null;

export function sameBase(a: AnswerBase, b: AnswerBase): boolean {
  return a?.messageId === b?.messageId && a?.version === b?.version;
}

/** Unsent text of one standup day. */
export interface AnswerDraft {
  /** Field values by question id. */
  texts: Readonly<Record<string, string>>;
  /** The saved answer the text was typed over. */
  base: AnswerBase;
}

interface DraftsState {
  /** By run id. A draft exists only while the fields differ from the saved answer. */
  drafts: Readonly<Record<string, AnswerDraft>>;
}

/**
 * Drafts live outside the form, so a click away, another day, a failed send or a new read of the
 * day does not lose them. They are not stored on disk.
 */
const draftsStore = createStore<DraftsState>()(() => ({ drafts: {} }));

// A draft belongs to the signed-in session: the next user must never see it (as composer drafts).
let endedSessions = 0;
let generation = getSessionGeneration();
sessionStore.subscribe((state, previous) => {
  const ended = previous.accessToken !== undefined && state.accessToken === undefined;
  if (ended || generation !== getSessionGeneration()) {
    generation = getSessionGeneration();
    endedSessions += 1;
    draftsStore.setState({ drafts: {} });
  }
});

/**
 * Names the session a request starts in: what it brings back belongs to nobody once the stamp has
 * changed. The generation alone misses a sign-out in another tab and a rejected refresh, which
 * only take the token; the count alone lags behind a sign-out of this tab until the server answers
 * it. A token refresh keeps the stamp. (As the AI panel's drafts, UL-401; UL-839 shares it.)
 */
export function answerSessionStamp(): string {
  return `${String(getSessionGeneration())}:${String(endedSessions)}`;
}

// Closing or reloading the page is the one way a draft is lost: the browser asks first.
function warnBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

draftsStore.subscribe(({ drafts }) => {
  if (typeof window === 'undefined') return;
  if (Object.keys(drafts).length > 0) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
});

export function useAnswerDraft(runId: string): AnswerDraft | undefined {
  return useStore(draftsStore, (state) => state.drafts[runId]);
}

export function getAnswerDraft(runId: string): AnswerDraft | undefined {
  return draftsStore.getState().drafts[runId];
}

export function setAnswerDraft(runId: string, draft: AnswerDraft): void {
  draftsStore.setState((state) => ({ drafts: { ...state.drafts, [runId]: draft } }));
}

export function dropAnswerDraft(runId: string): void {
  draftsStore.setState((state) => ({
    drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => id !== runId)),
  }));
}

/** Test-only. Not re-exported from the slice. */
export function resetAnswerDrafts(): void {
  draftsStore.setState({ drafts: {} });
}
