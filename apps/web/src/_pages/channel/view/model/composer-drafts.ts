import { useMemo } from 'react';
import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';
import { keyOf, type OutgoingMessage, type OutgoingMessageFailure } from './outgoing-messages';

interface ComposerDraftsState {
  drafts: Record<string, string>;
  clientMsgIds: Record<string, string>;
  /** Backup of sends that have not been confirmed by the server yet. Kept outside the query cache
   * so a failed or pending send can be restored even if the channel page is evicted from the cache. */
  pendingSends: Record<string, OutgoingMessage[]>;
}

const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
  clientMsgIds: {},
  pendingSends: {},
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
    composerDraftsStore.setState({ drafts: {}, clientMsgIds: {}, pendingSends: {} }, true);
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

/** Backed-up sends for one channel that have not been confirmed by the server yet. */
export function usePendingChannelSends(channelId: string): readonly OutgoingMessage[] {
  const state = useStore(composerDraftsStore);
  return useMemo(() => state.pendingSends[channelId] ?? [], [state.pendingSends, channelId]);
}

/** Whether one channel still has a backed-up outgoing send under this `clientMsgId`. */
export function hasPendingChannelSend(channelId: string, clientMsgId: string): boolean {
  const rows = composerDraftsStore.getState().pendingSends[channelId] ?? [];
  return rows.some((row) => keyOf(row.clientMsgId) === keyOf(clientMsgId));
}

/**
 * Backs up one outgoing send outside the query cache. If a row with the same `clientMsgId` already
 * exists, its `createdAt` is preserved so retries keep the original position in the feed.
 */
export function addPendingChannelSend(channelId: string, row: OutgoingMessage): void {
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(row.clientMsgId));
    if (index === -1) {
      return {
        pendingSends: { ...state.pendingSends, [channelId]: [...existing, row] },
      };
    }
    const next = [...existing];
    const old = existing[index];
    if (!old) return state;
    next[index] = { ...row, createdAt: old.createdAt };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/** Removes a send from the backup store, for example when the user dismisses it. */
export function removePendingChannelSend(channelId: string, clientMsgId: string): void {
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const next = existing.filter((r) => keyOf(r.clientMsgId) !== keyOf(clientMsgId));
    if (next.length === existing.length) return state;
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/** Removes a confirmed send from the backup store. */
export function confirmPendingChannelSend(channelId: string, clientMsgId: string): void {
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const next = existing.filter((r) => keyOf(r.clientMsgId) !== keyOf(clientMsgId));
    if (next.length === existing.length) return state;
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/** Marks a backed-up send as failed. */
export function failPendingChannelSend(
  channelId: string,
  clientMsgId: string,
  failure: OutgoingMessageFailure,
): void {
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(clientMsgId));
    if (index === -1) return state;
    const next = [...existing];
    const row = next[index];
    if (!row) return state;
    next[index] = { ...row, status: 'failed', failure };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/**
 * Clears one channel's draft and idempotency key after a send was submitted, but only if the stored
 * key is still the one that send used. A send that finishes late (the composer was unmounted and
 * the user has typed a new draft since) must not wipe the new text.
 */
export function clearSubmittedChannelDraft(channelId: string, clientMsgId: string): void {
  composerDraftsStore.setState((state) => {
    if (state.clientMsgIds[channelId] !== clientMsgId) return state;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { [channelId]: _draft, ...drafts } = state.drafts;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { [channelId]: _key, ...clientMsgIds } = state.clientMsgIds;
    return { drafts, clientMsgIds };
  });
}

/** Test-only: drops every channel draft, idempotency key and pending-send backup. Not re-exported from the page slice. */
export function resetComposerDrafts(): void {
  composerDraftsStore.setState({ drafts: {}, clientMsgIds: {}, pendingSends: {} }, true);
}
