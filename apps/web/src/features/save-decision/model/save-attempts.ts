import type { ErrorCode } from '@app/contracts';
import { createAttemptStore } from '@/shared/api';
import type { DecisionFormValues } from './form-schema';

/** The decisions being saved, by source message. */
export const saveAttempts = createAttemptStore<DecisionFormValues>(
  'decision.client_request_id_reused' satisfies ErrorCode,
);

/** Whether the fields hold this content, as the form sends it: trimmed. */
export function isSameDecision(fields: DecisionFormValues, sent: DecisionFormValues): boolean {
  return fields.title.trim() === sent.title && fields.body.trim() === sent.body;
}
