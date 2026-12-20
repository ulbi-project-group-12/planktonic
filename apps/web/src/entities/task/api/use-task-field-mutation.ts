import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  type TaskResponse,
  TaskVersionConflictResponseSchema,
  type UpdateTaskRequest,
} from '@app/contracts';
import { hasApiStatus, isApiError, taskUpdate } from '@/shared/api';
import type { TaskFieldConfig, TaskPatchKey, TaskPatchValue } from '../model/task-fields';
import { lastServerTask, overlaysOf, withPendingEdits } from './pending-task-edits';
import { refreshMyTasks, taskKeys } from './tasks';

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
 * - `saving` — `value` is on the card optimistically and the request is in flight;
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
}

/** The context `onMutate` hands to the other callbacks of the same save. */
interface SaveContext<K extends TaskPatchKey> {
  /**
   * What the card showed right before the optimistic write: the rollback target, unless the
   * server sent a newer task meanwhile.
   */
  previous: TaskPatchValue<K>;
  /** The version of the task the card showed right before the optimistic write. */
  version: number;
  /**
   * The field config of the time of the save. A re-render can pass a new config (the status
   * select rebuilds it from the columns it knows); the rollback needs the one that wrote.
   */
  field: TaskFieldConfig<K>;
  /** The identity of this save's entry among the pending edits. */
  token: object;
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
 * field; the field's editor stays disabled while `state.status === 'saving'`.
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
 * - `retry()` — after a conflict, saves the kept value over the task the user now sees (the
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

  // Looked up at each use, never kept from a render: the pending edits of the card are one map
  // for the whole client, whichever render of whichever field hook writes to it.
  const overlays = () => overlaysOf(queryClient, detailKey);

  /**
   * Writes a server task into the cache unless a newer one is already there, with the pending
   * optimistic values of the card's other fields put back over it. Returns whether it was
   * written.
   */
  const putServerTask = (task: TaskResponse): boolean => {
    const current = queryClient.getQueryData<TaskResponse>(detailKey);
    if (current && current.version > task.version) return false;
    queryClient.setQueryData<TaskResponse>(
      detailKey,
      withPendingEdits(queryClient, detailKey, task),
    );
    return true;
  };

  const send = async ({ value, base }: SaveVariables<V>): Promise<TaskResponse> => {
    let version = base.version;
    for (let attempt = 0; ; attempt += 1) {
      // The computed key loses the field's type; `TaskPatchValue<K>` is exactly `UpdateTaskRequest[K]`.
      const body = { version, [field.key]: value } as UpdateTaskRequest;
      try {
        return await taskUpdate(workspaceSlug, projectKey, taskKey, body);
      } catch (error) {
        const latest = conflictTask(error);
        if (!latest) throw error;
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

  const mutation = useMutation({
    mutationFn: send,
    onMutate: async ({ value }: SaveVariables<V>): Promise<SaveContext<K> | undefined> => {
      // A refetch in flight would land after the optimistic value and wipe it from the card.
      await queryClient.cancelQueries({ queryKey: detailKey });
      const task = queryClient.getQueryData<TaskResponse>(detailKey);
      if (!task) return undefined;
      const writer = field;
      const token = {};
      overlays().set(token, (current) => writer.apply(current, value));
      queryClient.setQueryData<TaskResponse>(detailKey, writer.apply(task, value));
      // The rollback target can be newer than `base.value` when a refetch landed while the user
      // was typing.
      return { previous: writer.read(task), version: task.version, field: writer, token };
    },
    onSuccess: async (task, _variables, context) => {
      if (context) overlays().delete(context.token);
      // A detail GET started during the save can carry the pre-PATCH task: it must not land
      // after the answer and put the old value back as fresh data.
      await queryClient.cancelQueries({ queryKey: detailKey });
      // A newer task is already on the card: somebody changed it after our commit, and a read
      // that landed meanwhile may still carry our value over theirs. Read it again.
      if (!putServerTask(task)) void queryClient.invalidateQueries({ queryKey: detailKey });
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
    onError: async (error, { value }, context) => {
      if (context) overlays().delete(context.token);
      const writer = context?.field ?? field;
      const showsOurs = (task: TaskResponse | undefined) =>
        task !== undefined && (writer.equals ?? Object.is)(writer.read(task), value);
      const latest = conflictTask(error);
      if (latest) {
        await queryClient.cancelQueries({ queryKey: detailKey });
        if (putServerTask(latest)) return;
        // The cache already holds a newer server task than this 409's. Its value of this field
        // is not ours to replace with an older one: if it may still be our optimistic value
        // (another field's answer put it back), read the task again instead.
        if (showsOurs(queryClient.getQueryData<TaskResponse>(detailKey))) {
          void queryClient.invalidateQueries({ queryKey: detailKey });
        }
        return;
      }
      // Roll back only our own optimistic value: another field's edit may share the cache. A read
      // that landed during the save carried our value over the server's newer one: roll back to
      // that newer server value, not to the older one the card showed before the save.
      if (context) {
        const server = lastServerTask(queryClient, detailKey);
        const target =
          server && server.version > context.version ? writer.read(server) : context.previous;
        queryClient.setQueryData<TaskResponse>(detailKey, (task) =>
          task && showsOurs(task) ? writer.apply(task, target) : task,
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
  } else if (mutation.isError && variables) {
    state = conflictTask(error)
      ? { status: 'conflict', value: variables.value }
      : { status: 'error', value: variables.value, error, retryable: isRetryable(error) };
  }

  const run = (next: SaveVariables<V>) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    mutate(next);
  };

  const save = (value: V, base: TaskFieldBase<V>) => {
    run({ value, base });
  };

  const retry = () => {
    if (!mutation.isError || !variables) return;
    if (conflictTask(error)) {
      const task = queryClient.getQueryData<TaskResponse>(detailKey);
      if (!task) return;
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
  retry: () => void;
  dismiss: () => void;
}
