import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { TaskResponse } from '@app/contracts';

/** An optimistic value still waiting for its answer, re-applied over every server task. */
type PendingOverlay = (task: TaskResponse) => TaskResponse;

/** The pending edits of one task card, and the newest task the server sent for it. */
interface CardEdits {
  overlays: Map<object, PendingOverlay>;
  /**
   * The newest server task of the card as the server sent it, before any overlay. A read that
   * lands during a save shows the value being saved, so the cache no longer holds the server's
   * value of that field: a failed save rolls back to this one.
   */
  server?: TaskResponse;
}

/**
 * The pending optimistic values per task card, shared by the field mutations of one card. The
 * priority and the deadline are separate mutations: when one answers, the server task it brings
 * still has the old value of the other, so the other's pending value is put back over it instead
 * of vanishing from the card until its own answer.
 */
const pendingEdits = new WeakMap<QueryClient, Map<string, CardEdits>>();

function cardEditsOf(queryClient: QueryClient, detailKey: QueryKey): CardEdits {
  let byTask = pendingEdits.get(queryClient);
  if (!byTask) {
    byTask = new Map();
    pendingEdits.set(queryClient, byTask);
  }
  const id = JSON.stringify(detailKey);
  let edits = byTask.get(id);
  if (!edits) {
    edits = { overlays: new Map() };
    byTask.set(id, edits);
  }
  return edits;
}

export function overlaysOf(queryClient: QueryClient, detailKey: QueryKey) {
  return cardEditsOf(queryClient, detailKey).overlays;
}

/** The newest task of the card the server sent, without the values still being saved. */
export function lastServerTask(
  queryClient: QueryClient,
  detailKey: QueryKey,
): TaskResponse | undefined {
  return pendingEdits.get(queryClient)?.get(JSON.stringify(detailKey))?.server;
}

/**
 * Forgets every pending edit and server task of this client, in place: a map handed out by
 * `overlaysOf` stays the one every later save of that card writes to. Called when the session
 * changes (sign-out, the next account), before or with `queryClient.clear()`: the client outlives
 * the session, and an unsent title of one account must never reach the reads of the next.
 */
export function clearPendingTaskEdits(queryClient: QueryClient): void {
  for (const edits of pendingEdits.get(queryClient)?.values() ?? []) {
    edits.overlays.clear();
    edits.server = undefined;
  }
}

/**
 * A task as the server sent it, with the values the user is still saving put over it. A save
 * that will never settle leaves its value behind: `queryClient.clear()` drops a paused save with
 * the cache. With no save running, every value left is such a leftover, and none of them may
 * reach the reads after it. The session change clears them anyway (`clearPendingTaskEdits`).
 */
export function withPendingEdits(
  queryClient: QueryClient,
  detailKey: QueryKey,
  task: TaskResponse,
): TaskResponse {
  if (queryClient.isMutating() === 0) {
    for (const edits of pendingEdits.get(queryClient)?.values() ?? []) edits.overlays.clear();
  }
  const edits = cardEditsOf(queryClient, detailKey);
  if (!edits.server || edits.server.version <= task.version) edits.server = task;
  let next = task;
  for (const overlay of edits.overlays.values()) next = overlay(next);
  return next;
}
