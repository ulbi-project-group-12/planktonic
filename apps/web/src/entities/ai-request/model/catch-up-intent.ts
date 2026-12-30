import { createStore, useStore } from 'zustand';
import { getSessionStamp } from '@/shared/api';

/** "Summarize what I missed", pressed on a channel page for the AI panel to carry out. */
export interface CatchUpIntent {
  workspaceSlug: string;
  channelId: string;
  /** The messages after this one were missed. */
  afterSeq: string;
  /** Gets the focus back once the panel closes. */
  openedFrom: HTMLElement | null;
}

/**
 * Between the page, which may not import the panel (its code loads apart from the page), and the
 * panel. A press made before that code is there waits here. It belongs to the session it was made in.
 */
const store = createStore<{ intent: (CatchUpIntent & { session: string }) | null }>()(() => ({
  intent: null,
}));

function intentFor(workspaceSlug: string, { intent } = store.getState()): CatchUpIntent | null {
  return intent?.workspaceSlug === workspaceSlug && intent.session === getSessionStamp()
    ? intent
    : null;
}

export function askCatchUp(intent: CatchUpIntent): void {
  store.setState({ intent: { ...intent, session: getSessionStamp() } });
}

/** Hands the press over, once. One made for another workspace or session is dropped. */
export function takeCatchUp(workspaceSlug: string): CatchUpIntent | null {
  const intent = intentFor(workspaceSlug);
  if (store.getState().intent !== null) store.setState({ intent: null });
  return intent;
}

export function useCatchUpIntent(workspaceSlug: string): CatchUpIntent | null {
  return useStore(store, (state) => intentFor(workspaceSlug, state));
}
