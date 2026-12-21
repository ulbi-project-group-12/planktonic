import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { TaskResponse } from '@app/contracts';
import type { TaskFieldConfig, TaskPatchKey, TaskPatchValue } from '../model/task-fields';

/**
 * What the user's edit was based on: the task version and the field's value they saw when they
 * started editing. The base decides whether a 409 is a real conflict on this field or only a
 * change of another field that can be merged.
 */
export interface TaskFieldBase<V> {
  version: number;
  value: V;
  /**
   * The user's own earlier values that may have reached the server without an answer: finding one
   * of them there is not somebody else's change.
   */
  unconfirmed?: readonly UnconfirmedValue<V>[];
}

/**
 * A value whose save got no answer, and the version it was last sent at. The server refuses a save
 * at an older version than the task has, so a newer task without the value says that it did not
 * land and will not.
 */
export interface UnconfirmedValue<V> {
  value: V;
  sentVersion: number;
}

/** What one save of a task field was started with. */
export interface SaveVariables<K extends TaskPatchKey> {
  value: TaskPatchValue<K>;
  base: TaskFieldBase<TaskPatchValue<K>>;
  /**
   * The field config of the time of the save. A re-render can pass a new config (the status
   * select rebuilds it from the columns it knows); the rollback needs the one that wrote.
   */
  field: TaskFieldConfig<K>;
  /** The session the save started in: an answer after the session ended is dropped. */
  epoch: string;
  progress: SaveProgress;
}

/** What has happened to a save since it started; changes while it runs. */
export interface SaveProgress {
  /** The version of its last request: newer than the base's after a merge. */
  sentVersion: number;
  /** A read of the card was refused meanwhile: a failure must not keep the value. */
  refused: boolean;
}

/**
 * Forgets the failed saves kept in the mutation cache (`useTaskFieldMutation`) under `key`: the
 * card's detail key for all its fields, or one field's key. With `saved`, a task the server sent,
 * only those whose value it already has: a save without an answer in time may have reached it.
 */
export function forgetFailedSaves(
  queryClient: QueryClient,
  key: QueryKey,
  saved?: TaskResponse,
): void {
  const cache = queryClient.getMutationCache();
  for (const save of cache.findAll({ mutationKey: key, status: 'error' })) {
    const { value, field } = save.state.variables as SaveVariables<TaskPatchKey>;
    if (!saved || (field.equals ?? Object.is)(field.read(saved), value)) cache.remove(save);
  }
}

/**
 * Forgets every value of a card the server refused to show: the failed saves now, and the ones
 * still running when they fail. Those stay in the cache until then, as they lock their fields.
 */
export function forgetRefusedSaves(queryClient: QueryClient, detailKey: QueryKey): void {
  forgetFailedSaves(queryClient, detailKey);
  const running = { mutationKey: detailKey, status: 'pending' as const };
  for (const save of queryClient.getMutationCache().findAll(running)) {
    (save.state.variables as SaveVariables<TaskPatchKey>).progress.refused = true;
  }
}
