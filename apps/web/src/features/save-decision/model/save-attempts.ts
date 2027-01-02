import type { ErrorCode } from '@app/contracts';
import { createAttemptStore } from '@/shared/api';
import type { DecisionFormValues } from './form-schema';

interface DecisionContent extends DecisionFormValues {
  /**
   * What the form was filled with from the message, which may be edited before the next opening: only
   * what differs from this was typed by the person.
   */
  prefill: DecisionFormValues;
  /** The fields the person has changed: they stay in view when the page is hidden (UL-1128). */
  typed: TypedFields;
}

export type TypedFields = Partial<Record<keyof DecisionFormValues, true>>;

/** The decisions being saved, by source: the id of the message, `thread:` before it for its thread. */
export const saveAttempts = createAttemptStore<DecisionContent>(
  'decision.client_request_id_reused' satisfies ErrorCode,
);

/** Whether the fields hold this content, as the form sends it: trimmed. */
export function isSameDecision(fields: DecisionFormValues, sent: DecisionFormValues): boolean {
  return fields.title.trim() === sent.title && fields.body.trim() === sent.body;
}
