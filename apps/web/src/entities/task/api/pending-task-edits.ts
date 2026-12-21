import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { TaskResponse, UpdateTaskRequest } from '@app/contracts';
import { getSessionGeneration } from '@/shared/api';

/** An optimistic value still waiting for its answer, re-applied over every server task. */
type PendingOverlay = (task: TaskResponse) => TaskResponse;

/** One save among the pending edits of a card: its identity, and the field it saves. */
export interface PendingEdit {
  key: keyof UpdateTaskRequest;
}

/** The pending edits of one task card, and the newest task the server sent while they wait. */
interface CardEdits {
  overlays: Map<PendingEdit, PendingOverlay>;
  /**
   * The newest server task of the card as the server sent it, before any overlay, kept only while
   * a save of the card is in flight: at first the task the card showed before the first save.
   * During a save the card shows the value being saved, so the cache does not hold the server's
   * value of that field: a failed save rolls back to this one.
   */
  server: TaskResponse;
}

/** The pending edits of one client, bound to the session they were made in. */
interface ClientEdits {
  /** The session generation the cards belong to (`@/shared/api`: sign-in, sign-out, takeover). */
  generation: number;
  /** How many times `clearPendingTaskEdits` ran for this client. */
  clears: number;
  cards: Map<string, CardEdits>;
}

/**
 * The pending optimistic values per task card, shared by the field mutations of one card. The
 * priority and the deadline are separate mutations: when one answers, the server task it brings
 * still has the old value of the other, so the other's pending value is put back over it instead
 * of vanishing from the card until its own answer.
 */
const pendingEdits = new WeakMap<QueryClient, ClientEdits>();

/**
 * The edits of this client in the current session. The client outlives the session, so the
 * edits of an earlier one (an unsent title of the previous account, the server task it last saw)
 * are dropped the moment the session changes, whatever path changed it. A card whose query is
 * removed (a revoked project, `queryClient.clear()`) drops its entry too.
 */
function clientEditsOf(queryClient: QueryClient): ClientEdits {
  const generation = getSessionGeneration();
  let edits = pendingEdits.get(queryClient);
  if (!edits) {
    const created: ClientEdits = { generation, clears: 0, cards: new Map() };
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'removed') created.cards.delete(event.query.queryHash);
    });
    pendingEdits.set(queryClient, created);
    edits = created;
  }
  if (edits.generation !== generation) {
    edits.generation = generation;
    edits.cards.clear();
  }
  return edits;
}

/**
 * The session a save starts in. A save whose session has ended since (sign-out, another account)
 * must not write its answer into the cache or the pending edits of the next one.
 */
export function pendingEditsEpoch(queryClient: QueryClient): string {
  const { generation, clears } = clientEditsOf(queryClient);
  return `${String(generation)}:${String(clears)}`;
}

/**
 * Puts a save's optimistic value over every server task of the card until it answers. `card` is
 * the task the card shows before that: with no other save in flight, it is the server's.
 */
export function addPendingEdit(
  queryClient: QueryClient,
  detailKey: QueryKey,
  card: TaskResponse,
  edit: PendingEdit,
  overlay: PendingOverlay,
): void {
  const { cards } = clientEditsOf(queryClient);
  const id = hashKey(detailKey);
  const edits = cards.get(id) ?? { overlays: new Map(), server: card };
  edits.overlays.set(edit, overlay);
  cards.set(id, edits);
}

/** Whether a save of this field is on the card and not answered yet, whoever started it. */
export function hasPendingEdit(
  queryClient: QueryClient,
  detailKey: QueryKey,
  key: PendingEdit['key'],
): boolean {
  const edits = clientEditsOf(queryClient).cards.get(hashKey(detailKey));
  return [...(edits?.overlays.keys() ?? [])].some((edit) => edit.key === key);
}

/**
 * Takes a save's value off the card and returns the newest server task of the card, without the
 * values being saved. Nothing is returned for a save that is no longer on the card (its query was
 * removed meanwhile): the card is not its to change. The last save of the card to answer drops
 * the card's entry, and the server task with it.
 */
export function removePendingEdit(
  queryClient: QueryClient,
  detailKey: QueryKey,
  edit: PendingEdit,
): TaskResponse | undefined {
  const { cards } = clientEditsOf(queryClient);
  const id = hashKey(detailKey);
  const edits = cards.get(id);
  if (!edits?.overlays.delete(edit)) return undefined;
  if (edits.overlays.size === 0) cards.delete(id);
  return edits.server;
}

/** Drops what is kept of a card the server refused to show (403, 404). */
export function forgetTaskCard(queryClient: QueryClient, detailKey: QueryKey): void {
  clientEditsOf(queryClient).cards.delete(hashKey(detailKey));
}

/**
 * Forgets every pending edit and server task of this client. Called when the session ends
 * (sign-out), before or with `queryClient.clear()`: an unsent title of one account must never
 * reach the reads of the next, and a save of the ended session that answers late writes nothing.
 */
export function clearPendingTaskEdits(queryClient: QueryClient): void {
  const edits = clientEditsOf(queryClient);
  edits.clears += 1;
  edits.cards.clear();
}

/**
 * A task as the server sent it, with the values the user is still saving put over it. A save
 * that will never settle leaves its value behind: `queryClient.clear()` drops a paused save with
 * the cache. With no save running, every value left is such a leftover, and none of them may
 * reach the reads after it.
 */
export function withPendingEdits(
  queryClient: QueryClient,
  detailKey: QueryKey,
  task: TaskResponse,
): TaskResponse {
  const { cards } = clientEditsOf(queryClient);
  if (queryClient.isMutating() === 0) cards.clear();
  const edits = cards.get(hashKey(detailKey));
  if (!edits) return task;
  if (edits.server.version <= task.version) edits.server = task;
  let next = task;
  for (const overlay of edits.overlays.values()) next = overlay(next);
  return next;
}
