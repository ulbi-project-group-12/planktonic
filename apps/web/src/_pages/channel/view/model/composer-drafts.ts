import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';

interface ComposerDraftsState {
  drafts: Record<string, string>;
  clientMsgIds: Record<string, string>;
}

const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
  clientMsgIds: {},
}));

// Drafts and idempotency keys belong to the signed-in session only. When the
// session ends (sign-out, here or in another tab, or a rejected refresh) or a new
// one starts (sign-in bumps the session generation) drop them so the next user
// never sees the previous user's unsent text. A routine token refresh swaps the
// access token within the same session and must keep the drafts.
let draftsGeneration = getSessionGeneration();
sessionStore.subscribe((state, prevState) => {
  const generation = getSessionGeneration();
  const sessionEnded = prevState.accessToken !== undefined && state.accessToken === undefined;
  if (sessionEnded || generation !== draftsGeneration) {
    draftsGeneration = generation;
    composerDraftsStore.setState({ drafts: {}, clientMsgIds: {} }, true);
  }
});

/** Current draft text for one channel. */
export function useComposerDraft(channelId: string): string {
  return useStore(composerDraftsStore, (state) => state.drafts[channelId] ?? '');
}

/** Replaces one channel's draft. */
export function setChannelDraft(channelId: string, value: string): void {
  composerDraftsStore.setState((state) => ({
    drafts: { ...state.drafts, [channelId]: value },
  }));
}

/** Removes one channel's draft from the store. */
export function clearChannelDraft(channelId: string): void {
  composerDraftsStore.setState((state) => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { [channelId]: _removed, ...rest } = state.drafts;
    return { drafts: rest };
  });
}

/** Current idempotency key for one channel's pending send. */
export function useChannelClientMsgId(channelId: string): string | undefined {
  return useStore(composerDraftsStore, (state) => state.clientMsgIds[channelId]);
}

/** Stores the idempotency key for one channel. */
export function setChannelClientMsgId(channelId: string, clientMsgId: string): void {
  composerDraftsStore.setState((state) => ({
    clientMsgIds: { ...state.clientMsgIds, [channelId]: clientMsgId },
  }));
}

/** Removes one channel's idempotency key. */
export function clearChannelClientMsgId(channelId: string): void {
  composerDraftsStore.setState((state) => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { [channelId]: _removed, ...rest } = state.clientMsgIds;
    return { clientMsgIds: rest };
  });
}

/** Test-only: drops every channel draft and idempotency key. Not re-exported from the page slice. */
export function resetComposerDrafts(): void {
  composerDraftsStore.setState({ drafts: {}, clientMsgIds: {} }, true);
}
