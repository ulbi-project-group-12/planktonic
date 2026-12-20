import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { TaskResponse } from '@app/contracts';

/** An optimistic value still waiting for its answer, re-applied over every server task. */
type PendingOverlay = (task: TaskResponse) => TaskResponse;

/**
 * The pending optimistic values per task card, shared by the field mutations of one card. The
 * priority and the deadline are separate mutations: when one answers, the server task it brings
 * still has the old value of the other, so the other's pending value is put back over it instead
 * of vanishing from the card until its own answer.
 */
const pendingOverlays = new WeakMap<QueryClient, Map<string, Map<object, PendingOverlay>>>();

export function overlaysOf(queryClient: QueryClient, detailKey: QueryKey) {
  let byTask = pendingOverlays.get(queryClient);
  if (!byTask) {
    byTask = new Map();
    pendingOverlays.set(queryClient, byTask);
  }
  const id = JSON.stringify(detailKey);
  let overlays = byTask.get(id);
  if (!overlays) {
    overlays = new Map();
    byTask.set(id, overlays);
  }
  return overlays;
}

/**
 * A task as the server sent it, with the values the user is still saving put over it. A save
 * that will never settle leaves its value behind: `queryClient.clear()` at sign-out drops a paused
 * save with the cache. With no save running, every value left is such a leftover, and none of them
 * may reach the reads after it (the next account's included). They are cleared in place: a map
 * handed out by `overlaysOf` stays the one every later save of that card writes to.
 */
export function withPendingEdits(
  queryClient: QueryClient,
  detailKey: QueryKey,
  task: TaskResponse,
): TaskResponse {
  if (queryClient.isMutating() === 0) {
    for (const overlays of pendingOverlays.get(queryClient)?.values() ?? []) overlays.clear();
  }
  let next = task;
  for (const overlay of overlaysOf(queryClient, detailKey).values()) next = overlay(next);
  return next;
}
