import { useRef } from 'react';
import {
  type Mutation,
  type MutationState,
  onlineManager,
  useMutation,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type TaskResponse,
  TaskVersionConflictResponseSchema,
  type UpdateTaskRequest,
} from '@app/contracts';
import { hasApiStatus, isApiError, taskUpdate } from '@/shared/api';
import { asCurrentConflict } from '../model/conflict-body';
import { keepHidden } from '../model/source-access';
import type { TaskFieldConfig, TaskPatchKey, TaskPatchValue } from '../model/task-fields';
import {
  addPendingEdit,
  type PendingEdit,
  pendingEditsEpoch,
  removePendingEdit,
  withPendingEdits,
} from './pending-task-edits';
import {
  forgetFailedSaves,
  type SaveVariables,
  type TaskFieldBase,
  type UnconfirmedValue,
} from './failed-task-saves';
import { isRefusal, refreshMyTasks, taskKeys } from './tasks';

/**
 * The save state of one field, for the card to render next to it:
 * - `idle` — nothing pending, the card shows the cached task;
 * - `saving` — `value` is on the card optimistically and the request is in flight, whichever
 *   instance of the hook sent it (the card may have been closed and opened again meanwhile);
 * - `conflict` — someone else changed this field: the card already shows their state (the 409
 *   carries it), `value` is the user's text kept for Retry (save over it) or editing again;
 * - `error` — network failure or another error: the field was rolled back and the task is read
 *   again; if the value was saved after all (no answer in time), that read settles the failure.
 *   `value` is kept, `retryable` is false for answers a repeat cannot change (400, 403, 404),
 *   `error` is for the message text.
 */
export type TaskFieldMutationState<V> =
  | { status: 'idle' }
  | { status: 'saving'; value: V }
  | { status: 'conflict'; value: V }
  | { status: 'error'; value: V; error: unknown; retryable: boolean };

/** The context `onMutate` hands to the other callbacks of the same save. */
interface SaveContext {
  /** This save among the pending edits of the card. */
  edit: PendingEdit;
}

/** How many times a 409 caused only by other fields is re-sent at the newer version. */
const MAX_MERGE_ATTEMPTS = 3;

/** The current task a version-conflict answer carries, or `undefined` for any other failure. */
export function conflictTask(error: unknown): TaskResponse | undefined {
  if (!isApiError(error) || error.status !== 409) return undefined;
  const parsed = TaskVersionConflictResponseSchema.safeParse(asCurrentConflict(error.body));
  return parsed.success ? parsed.data.task : undefined;
}

/** Failures a second identical request cannot fix: the screen offers no Retry for them. */
function isRetryable(error: unknown): boolean {
  return ![400, 403, 404].some((status) => hasApiStatus(error, status));
}

/** The browser is offline: the request was not even sent. */
class NotSentError extends Error {
  constructor() {
    super('No network: the save was not sent');
    this.name = 'NotSentError';
  }
}

/** Failures that do not tell whether the server saved the value: no answer, or a broken one. */
function mayHaveLanded(error: unknown): boolean {
  if (error instanceof NotSentError) return false;
  return !isApiError(error) || error.status >= 500;
}

/** The user's own values that may be on the server after a save failed with `error`. */
function unconfirmedAfter<K extends TaskPatchKey>(
  { value, base, progress }: SaveVariables<K>,
  error: unknown,
): UnconfirmedValue<TaskPatchValue<K>>[] {
  const earlier = base.unconfirmed ?? [];
  if (!mayHaveLanded(error)) return [...earlier];
  return [...earlier, { value, sentVersion: progress.sentVersion }];
}

/** Those of `values` that a task of `version` does not rule out. */
function stillUnconfirmed<V>(
  values: readonly UnconfirmedValue<V>[],
  version: number,
): UnconfirmedValue<V>[] {
  return values.filter(({ sentVersion }) => sentVersion >= version);
}

export interface UseTaskFieldMutationOptions<K extends TaskPatchKey> {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
  field: TaskFieldConfig<K>;
}

/**
 * The shared mutation of one task card field (UL-277; reused by UL-278–UL-281). One instance per
 * field; the field's editor stays disabled while `state.status === 'saving'`. One field of a card
 * has one save at a time: a second one would start from a card that shows our unsaved value over
 * the server's, and could overwrite somebody's change the user never saw.
 *
 * - `baseOf(task)` — the base of an edit that starts now, on the task the user sees.
 * - `save(value, base)` — puts `value` on the card at once (optimistic update of the detail
 *   cache) and sends `PATCH { version: base.version, [key]: value }`. On success the server's
 *   task replaces the cache and the project list is invalidated.
 * - A 409 whose current task still has `base.value` in this field means someone changed only
 *   other fields, and one that has a value of `base.unconfirmed` means that the user's own earlier
 *   save landed without an answer (UL-827): the same value is re-sent at the newer version (a
 *   field-level merge). From then on only the value of that 409 counts as seen. A 409
 *   whose current task already has `value` is a success (another tab, or a lost answer of an
 *   earlier attempt). Any other 409 is a conflict: the card takes the server's task from the
 *   answer and the user's value waits in `state`.
 * - Any other failure rolls the field back (only if the cache still shows the optimistic value)
 *   and reads the task again, so the card shows the actual state.
 * - `retry(task)` — after a conflict, saves the kept value over the task the user now sees (the
 *   explicit «save mine anyway»); after an error, repeats the same request with the same base, so
 *   a change made elsewhere meanwhile still surfaces as a conflict rather than being overwritten.
 * - `dismiss()` — forgets the kept value; the card keeps showing the server state.
 * - `withKeptValue(task)` — the task as the failed save would have it, to name its value: the card
 *   may have been opened again without the column or the person the value is an id of.
 *
 * A failed save stays in the mutation cache until the user retries, dismisses or edits the field
 * again, so a card closed during the save and opened again shows it too (UL-827). It is never put
 * on the card by itself. It also goes with the session, a refused read of the card, and a read that
 * shows the value saved after all (`forgetFailedSaves`).
 */
export function useTaskFieldMutation<K extends TaskPatchKey>({
  workspaceSlug,
  projectKey,
  taskKey,
  field,
}: UseTaskFieldMutationOptions<K>): TaskFieldMutation<TaskPatchValue<K>> {
  type V = TaskPatchValue<K>;
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(workspaceSlug, projectKey, taskKey);

  /** Whether the session the save started in is still the current one. */
  const isCurrent = ({ epoch }: SaveVariables<K>) => epoch === pendingEditsEpoch(queryClient);

  /** The task on the card; none when it is not loaded or the server refused the last read. */
  const shownTask = (): TaskResponse | undefined => {
    const query = queryClient.getQueryState<TaskResponse>(detailKey);
    return isRefusal(query?.error) ? undefined : query?.data;
  };

  /**
   * Writes a server task into the cache unless a newer one is already there, with the pending
   * optimistic values of the card's other fields put back over it. Returns whether it was
   * written. A source the card hides stays hidden (`keepHidden`). A card without a task stays so: the
   * answer of a save sent before a refused read does not say that the user may still see the task,
   * only a new read does.
   */
  const putServerTask = (task: TaskResponse): boolean => {
    const current = shownTask();
    if (!current || current.version > task.version) return false;
    queryClient.setQueryData<TaskResponse>(
      detailKey,
      withPendingEdits(queryClient, detailKey, keepHidden(current, task)),
    );
    return true;
  };

  /**
   * Shows a field as the server sent it in the read that brought the card's version. Only the
   * field: checklist and file changes reach the card without a new version, so `server` may lack
   * them.
   */
  const takeServerField = (server: TaskResponse | undefined, writer: TaskFieldConfig<K>) => {
    const current = shownTask();
    if (!server || current?.version !== server.version) return;
    queryClient.setQueryData<TaskResponse>(detailKey, writer.restore(current, server));
  };

  const send = async (variables: SaveVariables<K>): Promise<TaskResponse> => {
    const { value, base, field: writer, progress } = variables;
    const equals = writer.equals ?? Object.is;
    // Every request takes the token of the moment it leaves. A save that waited for a cancelled read
    // must not leave as the account that has signed in since.
    if (!isCurrent(variables)) throw new Error('The session ended before the save was sent');
    let version = base.version;
    let seen = base.value;
    let unconfirmed = base.unconfirmed ?? [];
    for (let attempt = 0; ; attempt += 1) {
      // The computed key loses the field's type; `TaskPatchValue<K>` is exactly `UpdateTaskRequest[K]`.
      const body = { version, [writer.key]: value } as UpdateTaskRequest;
      progress.sentVersion = version;
      // Not left to `fetch`: a value known not to have left is never taken for the user's own when
      // somebody else has set the same one (`base.unconfirmed`).
      if (!onlineManager.isOnline()) throw new NotSentError();
      try {
        return await taskUpdate(workspaceSlug, projectKey, taskKey, body);
      } catch (error) {
        const latest = conflictTask(error);
        // Nor may the repeat after a 409.
        if (!latest || !isCurrent(variables)) throw error;
        const current = writer.read(latest);
        if (equals(current, value)) return latest;
        const isKnown =
          equals(current, seen) || unconfirmed.some((own) => equals(current, own.value));
        if (attempt >= MAX_MERGE_ATTEMPTS || !isKnown) throw error;
        version = latest.version;
        // An older value that comes back later was put there by somebody else.
        seen = current;
        unconfirmed = stillUnconfirmed(unconfirmed, version);
      }
    }
  };

  // A click that lands before the re-render (a double click on Retry) must not send twice: the
  // render-time `isPending` is stale until React re-renders.
  const inFlightRef = useRef(false);

  const mutationKey = [...detailKey, field.key];
  // The saves of this field not answered yet or failed, also when the card was dropped from the
  // cache and loaded again meanwhile. A save of an ended session may never answer and locks nothing.
  const saves = {
    mutationKey,
    predicate: (save: Mutation) => isCurrent(save.state.variables as SaveVariables<K>),
  };
  const pendingSaves = { ...saves, status: 'pending' as const };
  const isFieldSaving = () => queryClient.isMutating(pendingSaves) > 0;

  const { mutate } = useMutation({
    mutationKey,
    // A failure waits for the user however long the card is closed; a success leaves at once.
    gcTime: Infinity,
    mutationFn: send,
    onMutate: async (variables: SaveVariables<K>): Promise<SaveContext | undefined> => {
      const { value, field: writer } = variables;
      // A refetch in flight would land after the optimistic value and wipe it from the card.
      await queryClient.cancelQueries({ queryKey: detailKey });
      const task = queryClient.getQueryData<TaskResponse>(detailKey);
      if (!task || !isCurrent(variables)) return undefined;
      const edit = { key: writer.key };
      addPendingEdit(queryClient, detailKey, task, edit, (current) => writer.apply(current, value));
      queryClient.setQueryData<TaskResponse>(detailKey, writer.apply(task, value));
      return { edit };
    },
    onSuccess: async (task, variables, context) => {
      // The session ended while the save was in flight: its answer belongs to nobody here now.
      if (!isCurrent(variables)) return;
      const server = context && removePendingEdit(queryClient, detailKey, context.edit);
      // A detail GET started during the save can carry the pre-PATCH task: it must not land
      // after the answer and put the old value back as fresh data.
      await queryClient.cancelQueries({ queryKey: detailKey });
      // A newer task is already on the card: somebody changed it after our commit, and the read
      // that brought it carried our value over theirs. Show theirs.
      if (!putServerTask(task)) takeServerField(server, variables.field);
      // Always read the task again: the cancelled read may have been the one bringing somebody's
      // newer change, and the answer may predate a checklist item or a file added meanwhile.
      void queryClient.invalidateQueries({ queryKey: detailKey });
      // The title is in the project's task list; other fields land there with their own slices.
      void queryClient.invalidateQueries({
        queryKey: taskKeys.list(workspaceSlug, projectKey),
      });
      // Title, status, assignee, priority and deadline are on the board card (UL-293).
      void queryClient.invalidateQueries({
        queryKey: taskKeys.board(workspaceSlug, projectKey),
      });
      // Done or reassigned, the task leaves "My work" (UL-310).
      void refreshMyTasks(queryClient, workspaceSlug);
    },
    onError: async (error, variables, context) => {
      if (!isCurrent(variables)) return;
      const { value, field: writer } = variables;
      const server = context && removePendingEdit(queryClient, detailKey, context.edit);
      const showsOurs = (task: TaskResponse | undefined) =>
        task !== undefined && (writer.equals ?? Object.is)(writer.read(task), value);
      const latest = conflictTask(error);
      if (latest) {
        await queryClient.cancelQueries({ queryKey: detailKey });
        // The cache can already hold a newer server task than this 409's, with our value put
        // over it: show the server's value from that task.
        if (!putServerTask(latest)) takeServerField(server, writer);
        // Read again for the same reasons as after a success.
        void queryClient.invalidateQueries({ queryKey: detailKey });
        return;
      }
      // Roll back only our own optimistic value: another field's edit may share the cache. The
      // target is the newest server value: a read may have brought a newer one during the save.
      // The field is taken over whole (the column, the person), not set by its id: the config of
      // the save may not know a column or a person the server sent meanwhile.
      if (server && shownTask()) {
        queryClient.setQueryData<TaskResponse>(detailKey, (task) =>
          task && showsOurs(task) ? writer.restore(task, server) : task,
        );
      }
      void queryClient.invalidateQueries({ queryKey: detailKey });
    },
    onSettled: (_task, error, variables) => {
      inFlightRef.current = false;
      if (error && isCurrent(variables) && !variables.progress.refused) return;
      const settled = queryClient
        .getMutationCache()
        .find({ predicate: (save) => save.state.variables === variables });
      if (settled) queryClient.getMutationCache().remove(settled);
    },
  });

  // One instance may have sent the save and another show it, so the cache is what both read.
  const lastSave = useMutationState({
    filters: saves,
    select: (save) => save.state as MutationState<TaskResponse, unknown, SaveVariables<K>>,
  }).at(-1);

  let state: TaskFieldMutationState<V> = { status: 'idle' };
  if (lastSave?.variables) {
    const { status, error, variables } = lastSave;
    const { value } = variables;
    if (status === 'pending') state = { status: 'saving', value };
    else if (status === 'error') {
      state = conflictTask(error)
        ? { status: 'conflict', value }
        : { status: 'error', value, error, retryable: isRetryable(error) };
    }
  }

  const dismiss = () => {
    forgetFailedSaves(queryClient, mutationKey);
  };

  const run = (next: Omit<SaveVariables<K>, 'epoch' | 'progress'>) => {
    if (inFlightRef.current || isFieldSaving()) return;
    inFlightRef.current = true;
    // The new save answers for the field from here on.
    dismiss();
    mutate({
      ...next,
      epoch: pendingEditsEpoch(queryClient),
      progress: { sentVersion: next.base.version, refused: false },
    });
  };

  const save = (value: V, base: TaskFieldBase<V>) => {
    run({ value, base, field });
  };

  const baseOf = (task: TaskResponse): TaskFieldBase<V> => {
    const base = { version: task.version, value: field.read(task) };
    const failed = queryClient
      .getMutationCache()
      .findAll({ ...saves, status: 'error' })
      .at(-1);
    if (!failed) return base;
    const unconfirmed = stillUnconfirmed(
      unconfirmedAfter(failed.state.variables as SaveVariables<K>, failed.state.error),
      task.version,
    );
    return unconfirmed.length > 0 ? { ...base, unconfirmed } : base;
  };

  const retry = (task: TaskResponse) => {
    const failed = queryClient.getMutationCache().findAll({ mutationKey, status: 'error' }).at(-1);
    if (!failed) return;
    const variables = failed.state.variables as SaveVariables<K>;
    // The kept value belongs to an ended session: the next account must not send it.
    if (!isCurrent(variables)) {
      dismiss();
      return;
    }
    const { value, base, field: writer } = variables;
    run({
      value,
      base: conflictTask(failed.state.error)
        ? { version: task.version, value: writer.read(task) }
        : { ...base, unconfirmed: unconfirmedAfter(variables, failed.state.error) },
      field: writer,
    });
  };

  const withKeptValue = (task: TaskResponse) =>
    lastSave?.variables ? lastSave.variables.field.apply(task, lastSave.variables.value) : task;

  return { state, baseOf, save, retry, dismiss, withKeptValue };
}

export interface TaskFieldMutation<V> {
  state: TaskFieldMutationState<V>;
  baseOf: (task: TaskResponse) => TaskFieldBase<V>;
  save: (value: V, base: TaskFieldBase<V>) => void;
  /** `task` is the one on screen at the click: a newer one may already be in the cache. */
  retry: (task: TaskResponse) => void;
  dismiss: () => void;
  withKeptValue: (task: TaskResponse) => TaskResponse;
}
