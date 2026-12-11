import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { stripMarkdown } from '@/shared/lib';

/**
 * What the save-decision window opens with (UL-377): the first line with words, as plain text,
 * for the title, and the whole message for the description. The user rewrites both into the
 * decision and its reasons — the record must stand without the discussion.
 */
export function decisionDraftFromMessage(body: string): { title: string; body: string } {
  const firstLine = body.split('\n').find((line) => line.trim().length > 0) ?? '';
  return {
    title: Array.from(stripMarkdown(firstLine)).slice(0, DECISION_TITLE_MAX_LENGTH).join(''),
    body: Array.from(body.trim()).slice(0, DECISION_BODY_MAX_LENGTH).join(''),
  };
}
