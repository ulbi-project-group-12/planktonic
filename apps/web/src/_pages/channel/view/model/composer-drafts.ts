import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';
import type { MentionPick } from './mention-input';
import { keyOf, type OutgoingMessage, type OutgoingMessageFailure } from './outgoing-messages';

interface ComposerDraftsState {
  drafts: Record<string, string>;
  /** Mentions picked from the suggestions in each channel's draft (UL-253), kept with the text. */
  mentions: Record<string, MentionPick[]>;
  /** Backup of sends that have not been confirmed by the server yet. Kept outside the query cache
   * so a failed or pending send can be restored even if the channel page is evicted from the cache. */
  pendingSends: Record<string, OutgoingMessage[]>;
}

const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
  mentions: {},
  pendingSends: {},
}));

// Drafts and unconfirmed sends belong to the signed-in session only. When the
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
    composerDraftsStore.setState({ drafts: {}, mentions: {}, pendingSends: {} }, true);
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

const NO_MENTIONS: readonly MentionPick[] = [];

/** Mentions picked in one channel's draft. */
export function useComposerMentions(channelId: string): readonly MentionPick[] {
  return useStore(composerDraftsStore, (state) => state.mentions[channelId] ?? NO_MENTIONS);
}

/** Replaces the mentions picked in one channel's draft. */
export function setChannelMentions(channelId: string, mentions: readonly MentionPick[]): void {
  composerDraftsStore.setState((state) => ({
    mentions: { ...state.mentions, [channelId]: [...mentions] },
  }));
}

const NO_PENDING_SENDS: readonly OutgoingMessage[] = [];

/** Backed-up sends for one channel that have not been confirmed by the server yet. */
export function usePendingChannelSends(channelId: string): readonly OutgoingMessage[] {
  // A selector, so typing in the composer (a draft change) does not re-render the feed.
  return useStore(
    composerDraftsStore,
    (state) => state.pendingSends[channelId] ?? NO_PENDING_SENDS,
  );
}

/** The backed-up outgoing send of one channel under this `clientMsgId`, if any. */
export function getPendingChannelSend(
  channelId: string,
  clientMsgId: string,
): OutgoingMessage | undefined {
  const rows = composerDraftsStore.getState().pendingSends[channelId] ?? [];
  return rows.find((row) => keyOf(row.clientMsgId) === keyOf(clientMsgId));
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
    next[index] = {
      ...row,
      createdAt: old.createdAt,
      ...(old.uncertain || row.uncertain ? { uncertain: true } : {}),
    };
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
    // Once any attempt of this send had an unknown outcome, later failures keep it unknown.
    const uncertain = row.uncertain === true || failure.outcomeUnknown === true;
    next[index] = {
      ...row,
      status: 'failed',
      failure: uncertain ? { ...failure, outcomeUnknown: true } : failure,
      ...(uncertain ? { uncertain: true } : {}),
    };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
}

/**
 * Turns a failed send back into a pending one synchronously, before its retry request starts, so a
 * second click in the same frame finds no failed row and cannot start a duplicate request. Returns
 * whether the row was failed (and is now pending).
 */
export function retryPendingChannelSend(channelId: string, clientMsgId: string): boolean {
  let retried = false;
  composerDraftsStore.setState((state) => {
    const existing = state.pendingSends[channelId] ?? [];
    const index = existing.findIndex((r) => keyOf(r.clientMsgId) === keyOf(clientMsgId));
    const row = existing[index];
    if (row?.status !== 'failed') return state;
    retried = true;
    const next = [...existing];
    next[index] = {
      clientMsgId: row.clientMsgId,
      body: row.body,
      ...(row.attachmentIds === undefined ? {} : { attachmentIds: row.attachmentIds }),
      createdAt: row.createdAt,
      status: 'pending',
      ...(row.uncertain || row.failure.outcomeUnknown ? { uncertain: true } : {}),
    };
    return { pendingSends: { ...state.pendingSends, [channelId]: next } };
  });
  return retried;
}

/** Test-only: drops every channel draft, idempotency key and pending-send backup. Not re-exported from the page slice. */
export function resetComposerDrafts(): void {
  composerDraftsStore.setState({ drafts: {}, mentions: {}, pendingSends: {} }, true);
}
