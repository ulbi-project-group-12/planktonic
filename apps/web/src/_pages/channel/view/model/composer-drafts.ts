import { createStore, useStore } from 'zustand';
import { getSessionGeneration, sessionStore } from '@/shared/api';
import { keyOf, type OutgoingMessage, type OutgoingMessageFailure } from './outgoing-messages';
import {
  clearStoredSends,
  deleteStoredSend,
  readStoredSends,
  saveStoredSend,
} from './outbox-storage';

interface ComposerDraftsState {
  drafts: Record<string, string>;
  /** Backup of sends that have not been confirmed by the server yet. Kept outside the query cache
   * so a failed or pending send can be restored even if the channel page is evicted from the cache. */
  pendingSends: Record<string, OutgoingMessage[]>;
}

const composerDraftsStore = createStore<ComposerDraftsState>()(() => ({
  drafts: {},
  pendingSends: {},
}));

// Drafts and unconfirmed sends belong to the signed-in session only. When the
// session ends (sign-out, here or in another tab, or a rejected refresh) or a new
// one starts (sign-in bumps the session generation) drop them so the next user
// never sees the previous user's unsent text. A routine token refresh swaps the
// access token within the same session and must keep the drafts.
let draftsGeneration = getSessionGeneration();
/** Counts session resets, so a restore that started before one never brings old sends back. */
let sessionResets = 0;
sessionStore.subscribe((state, prevState) => {
  const generation = getSessionGeneration();
  const sessionEnded = prevState.accessToken !== undefined && state.accessToken === undefined;
  if (sessionEnded || generation !== draftsGeneration) {
    draftsGeneration = generation;
    sessionResets += 1;
    composerDraftsStore.setState({ drafts: {}, pendingSends: {} }, true);
    // The stored copy may also hold sends this tab never loaded (another tab, an earlier visit).
    void clearStoredSends();
  }
});

/**
 * Mirrors every change of the unconfirmed sends into IndexedDB (UL-194): a new or changed row is
 * saved, a row that left the list (confirmed or removed by the user) is deleted. Rows are compared
 * by reference, since every store update replaces the rows it changes.
 */
function mirrorPendingSends(
  prev: Record<string, OutgoingMessage[]>,
  next: Record<string, OutgoingMessage[]>,
): void {
  for (const channelId of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const before = prev[channelId] ?? [];
    const after = next[channelId] ?? [];
    if (before === after) continue;
    const kept = new Set(after.map((row) => keyOf(row.clientMsgId)));
    for (const row of before) {
      if (!kept.has(keyOf(row.clientMsgId))) void deleteStoredSend(row.clientMsgId);
    }
    for (const row of after) {
      if (!before.includes(row)) void saveStoredSend(channelId, row);
    }
  }
}

composerDraftsStore.subscribe((state, prevState) => {
  if (state.pendingSends !== prevState.pendingSends) {
    mirrorPendingSends(prevState.pendingSends, state.pendingSends);
  }
});

/**
 * A send that was still in flight when the page went away may or may not have reached the server.
 * It comes back as failed with an unknown outcome: Retry is safe (the server deduplicates by
 * `clientMsgId`), and the row can only be hidden, never deleted as if it was certainly not sent.
 */
function restoredRow(row: OutgoingMessage): OutgoingMessage {
  if (row.status === 'failed') return row;
  return {
    clientMsgId: row.clientMsgId,
    body: row.body,
    createdAt: row.createdAt,
    status: 'failed',
    failure: { retryable: true, reason: 'interrupted', outcomeUnknown: true },
    uncertain: true,
  };
}

/**
 * Loads the sends a previous page left unconfirmed back into the store, ahead of anything sent
 * since this page started. A send already in the store under the same key wins. Once the channel's
 * feed loads, a send the server did store is confirmed by its canonical copy and leaves both the
 * store and IndexedDB.
 */
export async function restorePendingSends(): Promise<void> {
  const resetsAtStart = sessionResets;
  const stored = await readStoredSends();
  if (stored.length === 0 || sessionResets !== resetsAtStart) return;
  composerDraftsStore.setState((state) => {
    const restored: Record<string, OutgoingMessage[]> = {};
    for (const { channelId, row } of stored) {
      const current = state.pendingSends[channelId] ?? [];
      const known = [...current, ...(restored[channelId] ?? [])];
      if (known.some((r) => keyOf(r.clientMsgId) === keyOf(row.clientMsgId))) continue;
      restored[channelId] = [...(restored[channelId] ?? []), restoredRow(row)];
    }
    if (Object.keys(restored).length === 0) return state;
    const pendingSends = { ...state.pendingSends };
    for (const [channelId, rows] of Object.entries(restored)) {
      pendingSends[channelId] = [...rows, ...(pendingSends[channelId] ?? [])];
    }
    return { pendingSends };
  });
}

if (typeof window !== 'undefined') void restorePendingSends();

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
  composerDraftsStore.setState({ drafts: {}, pendingSends: {} }, true);
}
