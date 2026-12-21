import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/** A line that opens a fenced code block, on its own or as the start of a list item. */
const FENCE_OPEN = /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})[^`]*$/;

/**
 * At the start of a line (behind quote and list markers): a `<` that would open raw HTML, which
 * the renderer drops, or a `[label]:` that would be a definition, which it never shows. Mentions
 * and `<https://…>` stay.
 */
const HIDING_START =
  /^( {0,3}[\u00a0\u200b\u2060\ufeff]*(?:(?:>|[-*+]|\d{1,9}[.)])[ \t]*)*)(<(?!@|!here>|https?:|mailto:)|\[(?=[^\]\n]{0,500}\]:))/i;

interface Node {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  children?: Node[];
}

/**
 * Whether the renderer shows anything of the tree: nothing of raw HTML, definitions and unused
 * footnotes, and only the alt text of an image inside a link (`remarkLinkedImages` on the web).
 * No recursion: quotes nest as deep as the text is long.
 */
function hasText(root: Node): boolean {
  const pending = [{ node: root, inLink: false }];
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { node, inLink } = entry;
    if (['html', 'definition', 'footnoteDefinition'].includes(node.type)) continue;
    let shown = node.value ?? '';
    if (node.type === 'image') {
      shown = inLink ? (node.alt ?? node.url ?? '') : `${node.alt ?? ''}${node.url ?? ''}`;
    }
    if (shown.trim() !== '') return true;
    const link = inLink || node.type === 'link';
    for (const child of node.children ?? []) pending.push({ node: child, inLink: link });
  }
  return false;
}

/**
 * The longest answer parsed to see what it shows. The parser is superlinear on crafted input (see
 * `message-plain-text.ts`) and runs on the event loop: at this length a request costs a few
 * milliseconds at worst, at a whole message's length hundreds.
 */
const PARSED_MAX_LENGTH = 200;

/**
 * Whether a reader would see any text. A short answer is parsed as the renderer parses it; a long
 * one counts as visible if it has a letter or a digit.
 */
function showsText(markdown: string): boolean {
  if (markdown.length > PARSED_MAX_LENGTH) return /[\p{L}\p{N}]/u.test(markdown);
  // The web renders this token as `@here`, not as the HTML tag it looks like.
  const tree = fromMarkdown(markdown.replace(/<!here>/g, '@here'), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return hasText(tree);
}

/** Line starts that would hide text are escaped; code blocks stay as written. */
function escapeHidingStarts(lines: string[]): string {
  let fence: string | undefined;
  return lines
    .map((line) => {
      if (fence !== undefined) {
        if (line.trim().startsWith(fence)) fence = undefined;
        return line;
      }
      fence = FENCE_OPEN.exec(line)?.[1];
      return fence === undefined ? line.replace(HIDING_START, '$1\\$2') : line;
    })
    .join('\n');
}

/**
 * The answer as typed, except for what would make it disappear: a line start that would hide the
 * text after it is escaped, and an answer that would still show nothing ("-", "#", "1.", an empty
 * code block) is shown literally.
 */
function visible(text: string): string {
  const lines = text.split(/\r\n?|\n/);
  const escaped = escapeHidingStarts(lines);
  if (showsText(escaped)) return escaped;
  return lines.map((line) => line.trim().replace(/[!-/:-@[-`{-~]/g, '\\$&')).join('\n');
}

/** A question is the team's plain text: on one line, its Markdown characters taken literally. */
function plainLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_~[\]<]/g, '\\$&');
}

/**
 * Each answer is a quote of its own. A block left open in it (a code fence, a comment, a list)
 * ends where the quote ends, so no answer can swallow the question and answer after it.
 */
function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

/**
 * The Markdown of an answer's message: each answered question in bold with its answer quoted
 * under it, in the order of the run's questions; a question without an answer is left out. Task
 * keys and links in the answers stay as written, so they render as in any message.
 */
export function standupAnswerBody(
  questions: readonly { id: string; text: string }[],
  answers: readonly { questionId: string; text: string }[],
): string {
  const texts = new Map(answers.map((answer) => [answer.questionId, answer.text]));
  return questions
    .flatMap((question) => {
      const text = texts.get(question.id);
      if (text === undefined) return [];
      return [`**${plainLine(question.text)}**\n\n${quote(visible(text))}`];
    })
    .join('\n\n');
}
