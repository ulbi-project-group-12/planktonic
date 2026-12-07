import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from '@app/contracts';

/**
 * Markdown of the first line, reduced to plain text for the task title (UL-283). The composer
 * writes Markdown, the title is plain text, and unlike the description the title does not keep
 * the markup: asterisks and backticks in a one-line heading read as noise, so they are stripped.
 * This is a best-effort prefill — the user edits the title before submitting anyway.
 */
export function stripMarkdown(text: string): string {
  // Inline code is literal: the emphasis pass below must not see inside it, or a title like
  // `user_name_field` would lose the underscores together with the backticks. The spans are
  // parked behind noncharacter placeholders and restored once the markup is gone.
  const codeSpans: string[] = [];
  return (
    text
      // A code span opens with a run of N backticks and closes at the next run of exactly N:
      // ``a`b`` keeps its inner single backtick as content, so match equal runs, not lone ticks.
      .replace(/(`+)([\s\S]*?)\1(?!`)/g, (_match, _ticks: string, code: string) => {
        codeSpans.push(code);
        return `\uFFFF${String(codeSpans.length - 1)}\uFFFF`;
      })
      // Bold/italic asterisks (*** ** *), longest first; intraword `*` emphasis is legal markdown.
      .replace(/(\*{1,3})(\S(?:.*?\S)?|\S)\1/g, '$2')
      // Underscore emphasis (___ __ _), longest first: unlike `*`, `_` inside a word is no
      // emphasis at all, so snake_case identifiers in plain text keep their underscores.
      .replace(/(?<![\w\uFFFF])(_{1,3})(\S(?:.*?\S)?|\S)\1(?![\w\uFFFF])/g, '$2')
      // Strikethrough.
      .replace(/~~(.*?)~~/g, '$1')
      // Links and images: keep the visible text.
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Leading heading/quote/list markers of the line.
      .replace(/^\s{0,3}(#{1,6}|>|[-+*]|\d+\.)\s+/, '')
      .trim()
      .replace(/\uFFFF(\d+)\uFFFF/g, (_match, index: string) => codeSpans[Number(index)] ?? '')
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
