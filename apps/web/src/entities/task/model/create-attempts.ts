import { type ErrorCode, TaskKeyUsedResponseSchema } from '@app/contracts';
import { createAttemptStore, isApiError } from '@/shared/api';
import type { NewTaskFormValues } from './form-schema';

export type TypedTaskFields = Partial<Record<keyof NewTaskFormValues, true>>;

interface NewTaskContent extends NewTaskFormValues {
  /** The fields the person has changed: they stay in view when the page is hidden (UL-1128). */
  typed: TypedTaskFields;
}

/** The tasks being created, by the id of their window. */
export const createTaskAttempts = createAttemptStore<NewTaskContent>(
  'task.client_request_id_reused' satisfies ErrorCode,
);

/** Whether the fields hold this content, as the form sends it: trimmed. */
export function isSameNewTask(fields: NewTaskFormValues, sent: NewTaskFormValues): boolean {
  return (
    fields.projectKey === sent.projectKey &&
    fields.title.trim() === sent.title &&
    fields.description.trim() === sent.description
  );
}

/** The task an earlier request with this key has made; `null` when the reader cannot see it now. */
export function earlierTask(error: unknown): { key: string; projectKey: string } | null {
  if (!isApiError(error)) return null;
  const refusal = TaskKeyUsedResponseSchema.safeParse(error.body);
  const key = refusal.success ? refusal.data.taskKey : null;
  return key === null ? null : { key, projectKey: key.slice(0, key.lastIndexOf('-')) };
}
