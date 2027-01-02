import type { AiRequest, AiRequestErrorCode } from '@app/contracts';

/**
 * Whether asking again can cure a failed request. No for what only the admin changes: the switch,
 * the access key, the model and what a workspace's own provider refuses. Nor for a daily limit: it holds
 * until midnight UTC. Nor for a deleted discussion.
 */
export const AI_ERROR_RETRYABLE: Readonly<Record<AiRequestErrorCode, boolean>> = {
  'ai.disabled': false,
  'ai.source_gone': false,
  'ai.provider_unauthorized': false,
  'ai.provider_model_not_found': false,
  'ai.provider_refused': false,
  'ai.token_budget_exhausted': false,
  'ai.workspace_token_budget_exhausted': false,
  'ai.daily_requests_exhausted': false,
  'ai.workspace_daily_requests_exhausted': false,
  'ai.queue_timeout': true,
  'ai.generation_failed': true,
  'ai.provider_unreachable': true,
  'ai.provider_timeout': true,
};

/** A code newer than this build is not retried: nobody has said that it helps. */
export function isRetryable(request: Pick<AiRequest, 'status' | 'error'> | undefined): boolean {
  if (request?.status !== 'ERROR') return false;
  // Without a code the panel shows the text of `ai.generation_failed`.
  const known: Partial<Record<string, boolean>> = AI_ERROR_RETRYABLE;
  return known[request.error?.code ?? 'ai.generation_failed'] ?? false;
}
