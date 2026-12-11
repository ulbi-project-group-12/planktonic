import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from '@app/contracts';
import { stripMarkdown } from '@/shared/lib';

export { stripMarkdown };

/**
 * What the create-task dialog opens with (UL-283): the title is the stripped first line of the
 * message, the description keeps the raw Markdown — when task descriptions learn Markdown,
 * nothing will have been lost.
 */
export function taskDraftFromMessage(body: string): { title: string; description: string } {
  // Leading blank lines carry no words: the title comes from the first line that has any.
  const firstLine = body.split('\n').find((line) => line.trim().length > 0) ?? '';
  return {
    title: stripMarkdown(firstLine).slice(0, TASK_TITLE_MAX_LENGTH),
    description: body.slice(0, TASK_DESCRIPTION_MAX_LENGTH),
  };
}
