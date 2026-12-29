import { z } from 'zod';
import { AiResult } from '@app/contracts';
import type { AiHandlerOutput, AiReadScope } from './ai-handler.js';

const WithSources = z.object({
  answer: AiResult,
  readScope: z.object({ channelIds: z.array(z.string()), projectIds: z.array(z.string()) }),
});

/**
 * What `ai_requests.result` holds: the answer and, when the handler says it, where the texts of its
 * prompt came from (UL-397). The answer lies one level deeper then, so that an api from before
 * `readScope`, in a rolling deploy or after a rollback, finds no answer instead of one it would
 * show unchecked.
 */
export function storedAnswer({ result, readScope }: Pick<AiHandlerOutput, 'result' | 'readScope'>) {
  return readScope ? { answer: result, readScope: { ...readScope } } : result;
}

/** The stored value again, or null when it is no answer; `readScope` null: it does not say. */
export function readStoredAnswer(
  value: unknown,
): { result: AiResult; readScope: AiReadScope | null } | null {
  const stored = WithSources.safeParse(value);
  if (stored.success) return { result: stored.data.answer, readScope: stored.data.readScope };
  const plain = AiResult.safeParse(value);
  return plain.success ? { result: plain.data, readScope: null } : null;
}
