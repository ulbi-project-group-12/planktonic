import { useRef, useState } from 'react';
import { type Query, useMutation, useQueryClient } from '@tanstack/react-query';
import type { ChecklistItem, TaskResponse } from '@app/contracts';
import { taskKeys } from '@/entities/task';
import {
  assertNotedSession,
  getSessionStamp,
  hasApiStatus,
  isAnswerLost,
  noteSessionStamp,
  taskChecklistAdd,
  taskChecklistDelete,
  taskChecklistUpdate,
} from '@/shared/api';
import { uuidv7 } from '@/shared/lib';

/**
 * One checklist change. `add` carries a client id for its optimistic row: the row is on the card
 * before the server answers and is swapped for the server's item afterwards. `clientRequestId` is
 * the server's key of the item (UL-592): every try sends the same one, so an add whose answer was
 * lost makes no second item. `mayBeStored`: an earlier try got no clear answer.
 */
export type ChecklistAction =
  | { kind: 'add'; clientId: string; clientRequestId: string; text: string; mayBeStored?: boolean }
  | { kind: 'mark'; item: ChecklistItem; done: boolean }
  | { kind: 'delete'; item: ChecklistItem };

/**
 * The last failed change, kept for the banner: its card change is already rolled back and the
 * task is being read again. `retryable` is false for answers a repeat cannot change (400, 403,
 * 404), the same rule as the task field edits (UL-277). `mayBeStored` is true for an add that some
 * try may have made.
 */
export interface ChecklistFailure {
  action: ChecklistAction;
  error: unknown;
  retryable: boolean;
  mayBeStored: boolean;
}

function isRetryable(error: unknown): boolean {
  return ![400, 403, 404].some((status) => hasApiStatus(error, status));
}

function mayBeStored(action: ChecklistAction, error: unknown): boolean {
  if (action.kind !== 'add') return false;
  if (isAnswerLost(error)) return true;
  // The api looks for the key before anything a 409 is about: this one says the item is not there.
  return action.mayBeStored === true && !hasApiStatus(error, 409);
}

/** Whether a row is still the optimistic copy of an add in flight. */
export function isPendingItem(item: ChecklistItem): boolean {
  return item.id.startsWith('client-');
}

function newClientId(): string {
  return `client-${crypto.randomUUID()}`;
}

/**
 * Server items in display order (`position`, byte-wise like the database's `COLLATE "C"`), then
 * the optimistic rows of adds still in flight, which always land at the end.
 */
function inDisplayOrder(items: ChecklistItem[]): ChecklistItem[] {
  const saved = items.filter((item) => !isPendingItem(item));
  const pending = items.filter(isPendingItem);
  saved.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
  return [...saved, ...pending];
}

/** The checklist of a cached task, with an empty list for an answer cached before UL-281. */
function itemsOf(task: TaskResponse): ChecklistItem[] {
  return task.checklist ?? [];
}

/**
 * The tasks to read again when their last checklist change has settled: a change failed, or cancelled
 * a read that was under way. Outside the hook, for the changes go on when the page is left.
 */
const owedReads = new WeakSet<Query>();

interface UseTaskChecklistOptions {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/**
 * The checklist block's changes (UL-281), following the task field edits of UL-277: every change
 * shows on the card at once (an optimistic update of the task detail cache), a failure rolls
 * exactly that change back, has the task read again and waits in `failure` for «Retry» or a dismiss.
 * Changes never touch the task's `version`, so they run alongside a field edit without a 409.
 */
export function useTaskChecklist({ workspaceSlug, projectKey, taskKey }: UseTaskChecklistOptions) {
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(workspaceSlug, projectKey, taskKey);
  const [failure, setFailure] = useState<ChecklistFailure | null>(null);
  // The last mark asked for each item. The scope runs the requests one at a time, but every
  // `onMutate` runs at the click: an answer to an earlier mark must not undo a later one.
  const latestMarksRef = useRef(new Map<string, ChecklistAction>());

  /** Whether a later mark of the same item has been asked for since this one. */
  const isSuperseded = (action: ChecklistAction) =>
    action.kind === 'mark' && latestMarksRef.current.get(action.item.id) !== action;

  const updateItems = (update: (items: ChecklistItem[]) => ChecklistItem[]) => {
    queryClient.setQueryData<TaskResponse>(
      detailKey,
      (task) => task && { ...task, checklist: update(itemsOf(task)) },
    );
  };

  const mutationKey = ['task-checklist', ...detailKey];

  const oweRead = () => {
    const query = queryClient.getQueryCache().find({ queryKey: detailKey });
    if (query) owedReads.add(query);
  };

  /**
   * Stops the read under way. It may have left before the change reached the server, and would land
   * after it: a stored item would vanish from the card, a mark or a deleted row come back.
   *
   * A task marked stale is owed a read too: writing the change to the card clears that mark.
   */
  const stopRead = async () => {
    const reads = queryClient.getQueryCache().findAll({ queryKey: detailKey });
    if (reads.some(({ state }) => state.fetchStatus !== 'idle' || state.isInvalidated)) oweRead();
    await queryClient.cancelQueries({ queryKey: detailKey });
  };

  /** One read after the last of the changes asked for: any earlier one could miss the next. */
  const readWhenDone = () => {
    // The change that settles is still counted.
    if (queryClient.isMutating({ mutationKey }) > 1) return;
    const query = queryClient.getQueryCache().find({ queryKey: detailKey });
    if (query && owedReads.delete(query)) {
      void queryClient.invalidateQueries({ queryKey: detailKey });
    }
  };

  const send = async (action: ChecklistAction): Promise<ChecklistItem | null> => {
    assertNotedSession(action);
    switch (action.kind) {
      case 'add':
        return taskChecklistAdd(workspaceSlug, projectKey, taskKey, {
          text: action.text,
          clientRequestId: action.clientRequestId,
        });
      case 'mark':
        return taskChecklistUpdate(workspaceSlug, projectKey, taskKey, action.item.id, {
          done: action.done,
        });
      case 'delete':
        try {
          await taskChecklistDelete(workspaceSlug, projectKey, taskKey, action.item.id);
        } catch (error) {
          // Already gone (another tab, or the answer of an earlier attempt was lost): the card
          // shows what the user wanted.
          if (!hasApiStatus(error, 404)) throw error;
        }
        return null;
    }
  };

  const mutation = useMutation({
    mutationKey,
    mutationFn: send,
    // Not the client's `always`: without a network the changes wait on the card and leave in order
    // when it is back. Failed at once, only the last could be repeated (`failure` holds one), and the
    // text of the items typed before it would be lost.
    networkMode: 'online',
    // One change at a time per task: two quick adds must reach the server in the order the user
    // typed them, or the reload would show them swapped; a quick mark/unmark likewise ends on
    // the last answer.
    scope: { id: `task-checklist:${detailKey.join('/')}` },
    onMutate: async (action) => {
      const session = noteSessionStamp(action);
      // A refetch in flight would land after the optimistic change and wipe it from the card.
      await stopRead();
      // The session ended during the wait: the card is the next person's, nothing will be sent.
      if (session !== getSessionStamp()) return { session };
      if (action.kind === 'add') {
        updateItems((items) => [
          ...items,
          // The key is the server's to hand out; the row keeps the client id until it answers.
          { id: action.clientId, text: action.text, done: false, position: action.clientId },
        ]);
      } else if (action.kind === 'mark') {
        latestMarksRef.current.set(action.item.id, action);
        updateItems((items) =>
          items.map((item) => (item.id === action.item.id ? { ...item, done: action.done } : item)),
        );
      } else {
        updateItems((items) => items.filter((item) => item.id !== action.item.id));
      }
      return { session };
    },
    onSuccess: async (item, action, { session }) => {
      if (session !== getSessionStamp()) return;
      await stopRead();
      if (session !== getSessionStamp()) return;
      if (action.kind === 'add' && item) {
        // A refetch that landed meanwhile may already carry the item, or may have dropped the
        // optimistic row with a snapshot from before the insert: keep exactly one copy either way.
        updateItems((items) =>
          inDisplayOrder([
            ...items.filter((row) => row.id !== action.clientId && row.id !== item.id),
            item,
          ]),
        );
      } else if (action.kind === 'mark' && item) {
        // A later mark of this item is queued: its own answer settles the row.
        if (isSuperseded(action)) return;
        updateItems((items) => items.map((row) => (row.id === item.id ? item : row)));
      } else if (action.kind === 'delete') {
        // A read that landed before the server deleted the row may have put it back.
        updateItems((items) => items.filter((row) => row.id !== action.item.id));
      }
    },
    onError: (error, action, context) => {
      if (context && context.session !== getSessionStamp()) return;
      // Undo only this change, and only where the cache still shows it.
      if (action.kind === 'add') {
        updateItems((items) => items.filter((item) => item.id !== action.clientId));
      } else if (action.kind === 'mark') {
        // A later mark of this item already shows what the user wants now.
        if (!isSuperseded(action)) {
          updateItems((items) =>
            items.map((item) =>
              item.id === action.item.id && item.done === action.done
                ? { ...item, done: !action.done }
                : item,
            ),
          );
        }
      } else {
        updateItems((items) =>
          items.some((item) => item.id === action.item.id)
            ? items
            : inDisplayOrder([...items, action.item]),
        );
      }
      setFailure({
        action,
        error,
        retryable: isRetryable(error),
        mayBeStored: mayBeStored(action, error),
      });
      oweRead();
    },
    onSettled: (_item, _error, action, context) => {
      if (action.kind === 'mark' && !isSuperseded(action)) {
        latestMarksRef.current.delete(action.item.id);
      }
      if (context?.session === getSessionStamp()) readWhenDone();
    },
  });

  const { mutate } = mutation;

  return {
    failure,
    add: (text: string) => {
      mutate({ kind: 'add', clientId: newClientId(), clientRequestId: uuidv7(), text });
    },
    mark: (item: ChecklistItem, done: boolean) => {
      mutate({ kind: 'mark', item, done });
    },
    remove: (item: ChecklistItem) => {
      mutate({ kind: 'delete', item });
    },
    /** Repeats the failed change; an add gets a fresh row, the old one is already gone, and keeps its key. */
    retry: () => {
      if (!failure) return;
      const { action, mayBeStored } = failure;
      setFailure(null);
      mutate(action.kind === 'add' ? { ...action, clientId: newClientId(), mayBeStored } : action);
    },
    dismiss: () => {
      setFailure(null);
    },
  };
}
