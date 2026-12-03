import { createStore, useStore } from 'zustand';

interface ComposerDraftsState {
  drafts: Record<string, string>;
}

const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
}));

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

/** Test-only: drops every channel draft. Not re-exported from the page slice. */
export function resetComposerDrafts(): void {
  composerDraftsStore.setState({ drafts: {} }, true);
}
