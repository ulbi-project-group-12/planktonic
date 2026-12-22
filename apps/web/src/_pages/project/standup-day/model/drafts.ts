import { createStore, useStore } from 'zustand';
import type { StandupAnswer } from '@app/contracts';
import { getSessionStamp, sessionStore, type StandupRunDetail } from '@/shared/api';

/**
 * The saved answer as the form saw it: its message and version, `null` when there was none. The
 * message counts too, because a new answer starts at the same version as a deleted one.
 */
export type AnswerBase = { messageId: string; version: number } | null;

/**
 * Whether a send based on `base` is what made `stored`. The api also accepts a send whose text is
 * stored already, whoever stored it: another message, or a version further on, is not ours.
 */
export function storedBySend(base: AnswerBase, stored: NonNullable<AnswerBase>): boolean {
  return base === null
    ? stored.version === 1
    : stored.messageId === base.messageId && stored.version <= base.version + 1;
}

export function sameBase(a: AnswerBase, b: AnswerBase): boolean {
  return a?.messageId === b?.messageId && a?.version === b?.version;
}

/** Unsent text of one standup day. */
export interface AnswerDraft {
  /** Field values by question id. */
  texts: Readonly<Record<string, string>>;
  /** The saved answer the text was typed over. */
  base: AnswerBase;
  /** What that answer said: a field that still says it holds nothing unsent. */
  baseTexts: Readonly<Record<string, string>>;
}

/** What a send has just stored, while the day on screen may still show what it replaced. */
export interface SentAnswer {
  /** The day as it was on screen at the success: anything read since is newer than this answer. */
  run: StandupRunDetail;
  answer: StandupAnswer;
}

interface DraftsState {
  /** By run id. A draft exists only while the fields differ from the saved answer. */
  drafts: Readonly<Record<string, AnswerDraft>>;
  /** By run id. */
  sent: Readonly<Record<string, SentAnswer>>;
  /** Runs with a send on its way: a form opened meanwhile must know too. */
  sending: Readonly<Record<string, boolean>>;
}

const empty: DraftsState = { drafts: {}, sent: {}, sending: {} };

/**
 * Drafts live outside the form, so a click away, another day, a failed send or a new read of the
 * day does not lose them. They are not stored on disk.
 */
const draftsStore = createStore<DraftsState>()(() => empty);

// A draft belongs to the signed-in session: the next user must never see it (as composer drafts).
// Everything that ends a session also updates the session store, a sign-out here once the server
// has answered. An ordinary token refresh keeps the stamp, and the drafts.
let session = getSessionStamp();
sessionStore.subscribe(() => {
  if (session === getSessionStamp()) return;
  session = getSessionStamp();
  draftsStore.setState(empty);
});

// Closing or reloading the page is the one way a draft is lost: the browser asks first.
function warnBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

draftsStore.subscribe(({ drafts }) => {
  if (typeof window === 'undefined') return;
  if (Object.keys(drafts).length > 0) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
});

const without = <T>(record: Readonly<Record<string, T>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));

/** The day each mounted form shows, by run id. */
const shownRuns = new Map<string, StandupRunDetail>();

export function showRun(run: StandupRunDetail): void {
  shownRuns.set(run.id, run);
}

/** The form is gone: the next visit reads the cache, which has whatever a send stored. */
export function hideRun(runId: string): void {
  shownRuns.delete(runId);
  draftsStore.setState((state) => ({ sent: without(state.sent, runId) }));
}

export function shownRun(runId: string): StandupRunDetail | undefined {
  return shownRuns.get(runId);
}

export function startSending(runId: string): void {
  draftsStore.setState((state) => ({ sending: { ...state.sending, [runId]: true } }));
}

export function stopSending(runId: string): void {
  draftsStore.setState((state) => ({ sending: without(state.sending, runId) }));
}

export function isSending(runId: string): boolean {
  return draftsStore.getState().sending[runId] === true;
}

export function useSending(runId: string): boolean {
  return useStore(draftsStore, (state) => state.sending[runId] === true);
}

export function useSentAnswer(runId: string): SentAnswer | undefined {
  return useStore(draftsStore, (state) => state.sent[runId]);
}

/**
 * A send has succeeded: what it stored and what is left of the draft change in one step. The query
 * cache tells the page a moment later, and a form that saw the new draft next to the old saved
 * answer would drop the text or report a change that is its own.
 */
export function finishSend(runId: string, sent: SentAnswer, draft: AnswerDraft | undefined): void {
  draftsStore.setState((state) => ({
    sent: { ...state.sent, [runId]: sent },
    drafts: draft ? { ...state.drafts, [runId]: draft } : without(state.drafts, runId),
  }));
}

export function forgetSent(runId: string): void {
  draftsStore.setState((state) => ({ sent: without(state.sent, runId) }));
}

export function useAnswerDraft(runId: string): AnswerDraft | undefined {
  return useStore(draftsStore, (state) => state.drafts[runId]);
}

export function getSentAnswer(runId: string): SentAnswer | undefined {
  return draftsStore.getState().sent[runId];
}

export function getAnswerDraft(runId: string): AnswerDraft | undefined {
  return draftsStore.getState().drafts[runId];
}

export function setAnswerDraft(runId: string, draft: AnswerDraft): void {
  draftsStore.setState((state) => ({ drafts: { ...state.drafts, [runId]: draft } }));
}

export function dropAnswerDraft(runId: string): void {
  draftsStore.setState((state) => ({ drafts: without(state.drafts, runId) }));
}

/** Test-only. Not re-exported from the slice. */
export function resetAnswerDrafts(): void {
  draftsStore.setState(empty);
}
