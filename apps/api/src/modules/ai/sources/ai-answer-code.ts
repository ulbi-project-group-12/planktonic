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
 * - a span that opens and closes on one line. Two things are read before spans and end inside one:
 *   the cell of a table at `|`, the label of a definition at `]:`. Where the cleaned text may have
 *   one of them (`mayCutCode`), it is cleaned again with such spans as text (`strict`).
 *
 * An indented block and a fence inside a list or a quote depend on the lines before them, which the
 * cleaning may change: they are text.
 */
export interface MaskedCode {
  text: string;
  pieces: ReadonlyMap<string, string>;
}

const FIRST_PLACE = 0xe000;
/** The private-use area: 6 400 places. A text of its own must not have any of them. */
export const CODE_PLACES = /[\uE000-\uF8FF]/g;
const MAX_PIECES = 6_400;

export function maskCode(text: string, { strict }: { strict: boolean }): MaskedCode {
  const pieces = new Map<string, string>();
  const place = (code: string): string | null => {
    if (pieces.size === MAX_PIECES) return null;
    const character = String.fromCharCode(FIRST_PLACE + pieces.size);
    pieces.set(character, code);
    return character;
  };
  const lines = text.split('\n');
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
    if (block !== null) at = end;
  }
  return { text: masked.join('\n'), pieces };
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
