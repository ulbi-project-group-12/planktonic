import type { Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/**
 * The code of an answer, taken out while the rest of its text is cleaned (UL-397): one private-use
 * character stands for each piece, so no step reads, changes or joins anything through it.
 *
 * What counts as code must be code for the renderer too, or an address could hide in it. So only
 * what no text around it can change is taken; all else is text, and `cleanAnswerText` drops the
 * backticks and tildes that are left over, which could pair with a piece's own:
 *
 * - a fenced block that starts at the very beginning of a line, where no list or quote reaches, and
 *   that is closed;
 * - a fenced block inside a list or a quote, or indented, as the renderer's own parser finds it
 *   (`nestedFences`, UL-398). Such a block depends on the lines before it, which the cleaning may
 *   change: whoever takes it out parses the cleaned text again and checks that it still is one;
 * - a span that opens and closes on one line. Two things are read before spans and end inside one:
 *   the cell of a table at `|`, the label of a definition at `]:`. Where the cleaned text may have
 *   one of them (`mayCutCode`), it is cleaned again with such spans as text (`strict`).
 *
 * An indented block is text.
 */
export interface MaskedCode {
  text: string;
  pieces: ReadonlyMap<string, string>;
}

/** Where a block stands in a text. */
export interface CodeRange {
  start: number;
  end: number;
}

/** A line that may open a fence which is indented or inside a list or a quote: worth a parse. */
const NESTED_FENCE = /^(?:[ \t>]|[-+*][ \t]|\d{1,9}[.)][ \t])+(?:```|~~~)/m;

/**
 * The most the parser is given: it is superlinear on crafted input (`message-plain-text.ts`), and
 * an answer is cut to half of this anyway.
 */
export const MAX_PARSED_CHARS = 8_000;

/** The text as the renderer's parser reads it; null when it gives up, as on very deep nesting. */
export function parseMarkdown(text: string): Root | null {
  try {
    return fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  } catch {
    return null;
  }
}

/**
 * The fenced blocks of a parsed text, in their order. One at the top level counts only when it is
 * closed: an unclosed one takes all that follows with it. In a list or a quote it ends with that.
 */
export function fencedBlocks(text: string, tree: Root): CodeRange[] {
  const blocks: CodeRange[] = [];
  const walk = (node: Nodes, contained: boolean) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === 'code' && start !== undefined && end !== undefined) {
      const fence = /^(?:`{3,}|~{3,})/.exec(text.slice(start))?.[0];
      if (fence !== undefined && (contained || isClosed(text.slice(start, end), fence))) {
        blocks.push({ start, end });
      }
    }
    if (!('children' in node)) return;
    const holds = contained || node.type === 'listItem' || node.type === 'blockquote';
    for (const child of node.children) walk(child, holds);
  };
  walk(tree, false);
  return blocks;
}

function isClosed(block: string, fence: string): boolean {
  const lines = block.split('\n');
  return closingLine(lines, 1, fence) === lines.length - 1;
}

/** The blocks of `text` that only the parser can tell from text. */
export function nestedFences(text: string): CodeRange[] {
  if (!NESTED_FENCE.test(text)) return [];
  const read = text.slice(0, MAX_PARSED_CHARS);
  const tree = parseMarkdown(read);
  if (tree === null) return [];
  return fencedBlocks(read, tree);
}

const FIRST_PLACE = 0xe000;
/** The private-use area: 6 400 places. A text of its own must not have any of them. */
export const CODE_PLACES = /[\uE000-\uF8FF]/g;
const MAX_PIECES = 6_400;

export function maskCode(
  text: string,
  { strict, blocks = [] }: { strict: boolean; blocks?: readonly CodeRange[] },
): MaskedCode & { blocks: string[] } {
  const pieces = new Map<string, string>();
  const fenced: string[] = [];
  const place = (code: string): string | null => {
    if (pieces.size === MAX_PIECES) return null;
    const character = String.fromCharCode(FIRST_PLACE + pieces.size);
    pieces.set(character, code);
    return character;
  };
  let rest = '';
  let done = 0;
  for (const { start, end } of blocks) {
    const code = text.slice(start, end);
    const character = place(code);
    if (character === null) break;
    fenced.push(code);
    rest += text.slice(done, start) + character;
    done = end;
  }
  const lines = (rest + text.slice(done)).split('\n');
  const masked: string[] = [];
  let fences = true;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    const fence = fences ? /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line) : null;
    const end = fence ? closingLine(lines, at + 1, fence[1] ?? fence[2] ?? '') : -1;
    const block = end === -1 ? null : place(lines.slice(at, end + 1).join('\n'));
    // Never closed: all that follows would be its code. In doubt that is text; and it is one search.
    if (fence && block === null) fences = false;
    masked.push(block ?? maskSpans(line, strict, place));
    if (block !== null) {
      fenced.push(pieces.get(block) ?? '');
      at = end;
    }
  }
  return { text: masked.join('\n'), pieces, blocks: fenced };
}

export function unmaskCode({ text, pieces }: MaskedCode): string {
  return (
    text
      // Two spans side by side would become one longer run of backticks.
      .replace(/([\uE000-\uF8FF])(?=[\uE000-\uF8FF])/g, '$1 ')
      .replace(CODE_PLACES, (character) => pieces.get(character) ?? '')
  );
}

function closingLine(lines: readonly string[], from: number, fence: string): number {
  return lines.findIndex((line, index) => {
    if (index < from) return false;
    const end = line.replace(/^ {0,3}|[ \t]+$/g, '');
    return end.length >= fence.length && end === fence.charAt(0).repeat(end.length);
  });
}

/** Pairs each run of backticks with the next one of its length, as Markdown does. One pass. */
function maskSpans(line: string, strict: boolean, place: (code: string) => string | null): string {
  const runs = Array.from(line.matchAll(/`+/g), ({ 0: run, index }) => ({
    start: index,
    end: index + run.length,
    closes: undefined as number | undefined,
  }));
  const nextEnd = new Map<number, number>();
  for (const run of runs.toReversed()) {
    run.closes = nextEnd.get(run.end - run.start);
    nextEnd.set(run.end - run.start, run.end);
  }
  let masked = '';
  let done = 0;
  for (const { start, closes } of runs) {
    if (start < done || closes === undefined) continue;
    const code = line.slice(start, closes);
    const character = strict && /\||\]:/.test(code) ? null : place(code);
    if (character === null) continue;
    masked += line.slice(done, start) + character;
    done = closes;
  }
  return masked + line.slice(done);
}

/** Whether a table or the label of a definition may end inside a span of this text. */
export function mayCutCode({ text, pieces }: MaskedCode): boolean {
  // The line under the header of a table.
  if (text.split('\n').some((line) => line.includes('-') && !/[^ \t>|:-]/.test(line))) return true;
  let open = false;
  for (const [character] of text.matchAll(/\\[^]|[[\]\uE000-\uF8FF]/g)) {
    if (character === '[') open = true;
    else if (character === ']') open = false;
    else if (open && pieces.get(character)?.includes(']:')) return true;
  }
  return false;
}
