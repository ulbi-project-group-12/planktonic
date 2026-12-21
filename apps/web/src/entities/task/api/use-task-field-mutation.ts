import { useRef } from 'react';
import {
  type Mutation,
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
import type { TaskFieldConfig, TaskPatchKey, TaskPatchValue } from '../model/task-fields';
import {
  addPendingEdit,
  type PendingEdit,
  pendingEditsEpoch,
  removePendingEdit,
  withPendingEdits,
} from './pending-task-edits';
import { isRefusal, refreshMyTasks, taskKeys } from './tasks';

/**
 * What the user's edit was based on: the task version and the field's value they saw when they
 * started editing. The base decides whether a 409 is a real conflict on this field or only a
 * change of another field that can be merged.
 */
export interface TaskFieldBase<V> {
  version: number;
  value: V;
}

/**
 * The save state of one field, for the card to render next to it:
 * - `idle` — nothing pending, the card shows the cached task;
 * - `saving` — `value` is on the card optimistically and the request is in flight, whichever
 *   instance of the hook sent it (the card may have been closed and opened again meanwhile);
 * - `conflict` — someone else changed this field: the card already shows their state (the 409
 *   carries it), `value` is the user's text kept for Retry (save over it) or editing again;
 * - `error` — network failure or another error: the field was rolled back and the task is read
 *   again; `value` is kept, `retryable` is false for answers a repeat cannot change (400, 403,
 *   404), `error` is for the message text.
 */
export type TaskFieldMutationState<V> =
  | { status: 'idle' }
  | { status: 'saving'; value: V }
  | { status: 'conflict'; value: V }
  | { status: 'error'; value: V; error: unknown; retryable: boolean };

interface SaveVariables<V> {
  value: V;
  base: TaskFieldBase<V>;
  /** The session the save started in: an answer after the session ended is dropped. */
  epoch: string;
}

/** The context `onMutate` hands to the other callbacks of the same save. */
interface SaveContext<K extends TaskPatchKey> {
  /**
   * The field config of the time of the save. A re-render can pass a new config (the status
   * select rebuilds it from the columns it knows); the rollback needs the one that wrote.
   */
  field: TaskFieldConfig<K>;
  /** This save among the pending edits of the card. */
  edit: PendingEdit;
}

/** How many times a 409 caused only by other fields is re-sent at the newer version. */
const MAX_MERGE_ATTEMPTS = 3;

/** The current task a version-conflict answer carries, or `undefined` for any other failure. */
export function conflictTask(error: unknown): TaskResponse | undefined {
  if (!isApiError(error) || error.status !== 409) return undefined;
  const parsed = TaskVersionConflictResponseSchema.safeParse(error.body);
  return parsed.success ? parsed.data.task : undefined;
}

/** Failures a second identical request cannot fix: the screen offers no Retry for them. */
function isRetryable(error: unknown): boolean {
  return ![400, 403, 404].some((status) => hasApiStatus(error, status));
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
 * - `save(value, base)` — puts `value` on the card at once (optimistic update of the detail
 *   cache) and sends `PATCH { version: base.version, [key]: value }`. On success the server's
 *   task replaces the cache and the project list is invalidated.
 * - A 409 whose current task still has `base.value` in this field means someone changed only
 *   other fields: the same value is re-sent at the newer version (a field-level merge). A 409
 *   whose current task already has `value` is a success (another tab, or a lost answer of an
 *   earlier attempt). Any other 409 is a conflict: the card takes the server's task from the
 *   answer and the user's value waits in `state`.
 * - Any other failure rolls the field back (only if the cache still shows the optimistic value)
 *   and reads the task again, so the card shows the actual state.
 * - `retry(task)` — after a conflict, saves the kept value over the task the user now sees (the
 *   explicit «save mine anyway»); after an error, repeats the same request with the same base, so
 *   a change made elsewhere meanwhile still surfaces as a conflict rather than being overwritten.
 * - `dismiss()` — forgets the kept value; the card keeps showing the server state.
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
  const equals = field.equals ?? Object.is;

  /** Whether the session the save started in is still the current one. */
  const isCurrent = ({ epoch }: SaveVariables<V>) => epoch === pendingEditsEpoch(queryClient);

  /** The task on the card; none when it is not loaded or the server refused the last read. */
  const shownTask = (): TaskResponse | undefined => {
    const query = queryClient.getQueryState<TaskResponse>(detailKey);
    return isRefusal(query?.error) ? undefined : query?.data;
  };

  /**
   * Writes a server task into the cache unless a newer one is already there, with the pending
   * optimistic values of the card's other fields put back over it. Returns whether it was
   * written. A card without a task stays so: the answer of a save sent before a refused read does
   * not say that the user may still see the task, only a new read does.
   */
  const putServerTask = (task: TaskResponse): boolean => {
    const current = shownTask();
    if (!current || current.version > task.version) return false;
    queryClient.setQueryData<TaskResponse>(
      detailKey,
      withPendingEdits(queryClient, detailKey, task),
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

  const send = async (variables: SaveVariables<V>): Promise<TaskResponse> => {
    const { value, base } = variables;
    // Every request takes the token of the moment it leaves. A save that waited (for the network,
    // for a cancelled read) must not leave as the account that has signed in since.
    if (!isCurrent(variables)) throw new Error('The session ended before the save was sent');
    let version = base.version;
    for (let attempt = 0; ; attempt += 1) {
      // The computed key loses the field's type; `TaskPatchValue<K>` is exactly `UpdateTaskRequest[K]`.
      const body = { version, [field.key]: value } as UpdateTaskRequest;
      try {
        return await taskUpdate(workspaceSlug, projectKey, taskKey, body);
      } catch (error) {
        const latest = conflictTask(error);
        // Nor may the repeat after a 409.
        if (!latest || !isCurrent(variables)) throw error;
        const current = field.read(latest);
        if (equals(current, value)) return latest;
        if (attempt < MAX_MERGE_ATTEMPTS && equals(current, base.value)) {
          version = latest.version;
          continue;
        }
        throw error;
      }
    }
  };

  // A click that lands before the re-render (a double click on Retry) must not send twice: the
  // render-time `isPending` is stale until React re-renders.
  const inFlightRef = useRef(false);

  const mutationKey = [...detailKey, field.key];
  // The saves of this field not answered yet, also when the card was dropped from the cache and
  // loaded again meanwhile. A save of an ended session may never answer and locks nothing.
  const pendingSaves = {
    mutationKey,
    status: 'pending' as const,
    predicate: (save: Mutation) => isCurrent(save.state.variables as SaveVariables<V>),
  };
  const [savingValue] = useMutationState({
    filters: pendingSaves,
    select: (save) => (save.state.variables as SaveVariables<V>).value,
  });
  const isFieldSaving = () => queryClient.isMutating(pendingSaves) > 0;

  const mutation = useMutation({
    mutationKey,
    mutationFn: send,
    onMutate: async (variables: SaveVariables<V>): Promise<SaveContext<K> | undefined> => {
      const { value } = variables;
      // A refetch in flight would land after the optimistic value and wipe it from the card.
      await queryClient.cancelQueries({ queryKey: detailKey });
      const task = queryClient.getQueryData<TaskResponse>(detailKey);
      if (!task || !isCurrent(variables)) return undefined;
      const writer = field;
      const edit = { key: writer.key };
      addPendingEdit(queryClient, detailKey, task, edit, (current) => writer.apply(current, value));
      queryClient.setQueryData<TaskResponse>(detailKey, writer.apply(task, value));
      return { field: writer, edit };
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
      if (!putServerTask(task)) takeServerField(server, context?.field ?? field);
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
      const { value } = variables;
      const server = context && removePendingEdit(queryClient, detailKey, context.edit);
      const writer = context?.field ?? field;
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
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const { mutate, reset, variables, error } = mutation;

  let state: TaskFieldMutationState<V> = { status: 'idle' };
  if (mutation.isPending && variables) {
    state = { status: 'saving', value: variables.value };
  } else if (savingValue !== undefined && isFieldSaving()) {
    state = { status: 'saving', value: savingValue };
  } else if (mutation.isError && variables) {
    state = conflictTask(error)
      ? { status: 'conflict', value: variables.value }
      : { status: 'error', value: variables.value, error, retryable: isRetryable(error) };
  }

  const run = (next: Omit<SaveVariables<V>, 'epoch'>) => {
    if (inFlightRef.current || isFieldSaving()) return;
    inFlightRef.current = true;
    mutate({ value: next.value, base: next.base, epoch: pendingEditsEpoch(queryClient) });
  };

  const save = (value: V, base: TaskFieldBase<V>) => {
    run({ value, base });
  };

  const retry = (task: TaskResponse) => {
    if (!mutation.isError || !variables) return;
    // The kept value belongs to an ended session: the next account must not send it.
    if (!isCurrent(variables)) {
      reset();
      return;
    }
    if (conflictTask(error)) {
      run({ value: variables.value, base: { version: task.version, value: field.read(task) } });
      return;
    }
    run(variables);
  };

  return { state, save, retry, dismiss: reset };
}

export interface TaskFieldMutation<V> {
  state: TaskFieldMutationState<V>;
  save: (value: V, base: TaskFieldBase<V>) => void;
  /** `task` is the one on screen at the click: a newer one may already be in the cache. */
  retry: (task: TaskResponse) => void;
  dismiss: () => void;
}
