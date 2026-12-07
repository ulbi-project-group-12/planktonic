import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from '@app/contracts';

/**
 * Markdown of the first line, reduced to plain text for the task title (UL-283). The composer
 * writes Markdown, the title is plain text, and unlike the description the title does not keep
 * the markup: asterisks and backticks in a one-line heading read as noise, so they are stripped.
 * This is a best-effort prefill — the user edits the title before submitting anyway.
 */
export function stripMarkdown(text: string): string {
  return (
    text
      // Inline code: the backticks go, the code itself stays.
      .replace(/`([^`]*)`/g, '$1')
      // Bold/italic markers (*** ** * __ _), longest first.
      .replace(/(\*{1,3}|_{1,3})(\S(?:.*?\S)?|\S)\1/g, '$2')
      // Strikethrough.
      .replace(/~~(.*?)~~/g, '$1')
      // Links and images: keep the visible text.
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Leading heading/quote/list markers of the line.
      .replace(/^\s{0,3}(#{1,6}|>|[-+*]|\d+\.)\s+/, '')
      .trim()
  );
}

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
