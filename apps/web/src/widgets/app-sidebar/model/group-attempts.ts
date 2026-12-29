import { type ErrorCode, GroupConversationKeyUsedResponseSchema } from '@app/contracts';
import { createAttemptStore, isApiError } from '@/shared/api';

/** The groups being created: the ids of the chosen people, by workspace slug. */
export const groupAttempts = createAttemptStore<readonly string[]>(
  'channel.client_request_id_reused' satisfies ErrorCode,
);

/** Whether both are the same people, in any order. */
export function isSamePeople(one: readonly string[], other: readonly string[]): boolean {
  return one.length === other.length && one.every((id) => other.includes(id));
}

/** The group an earlier request with this key has made; `null` when the reader is not in it now. */
export function earlierGroupId(error: unknown): string | null {
  if (!isApiError(error)) return null;
  const refusal = GroupConversationKeyUsedResponseSchema.safeParse(error.body);
  return refusal.success ? refusal.data.channelId : null;
}
