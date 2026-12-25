import { MENTION_PATTERN } from '@app/contracts';

/**
 * The plain-text projection of a message body (`messages.body_text`, STACK §4.9): what search
 * indexes, and what search results and task source previews show.
 *
 * The text is what a reader of the rendered message sees, as far as a line-by-line pass can tell:
 * - markup characters go (`**bold**` gives `bold`), the words stay; `_` inside a word stays, so
 *   `snake_case_name` is still one identifier;
 * - a link keeps its label and loses its address (`[docs](https://x.y)` gives `docs`); a bare URL
 *   is its own label, so it stays; link definitions (`[ref]: https://…`) are dropped;
 * - an image keeps its alt text;
 * - inline code and code blocks keep their code, without backticks and fences: developers search
 *   code;
 * - HTML tags are dropped, as the renderer drops raw HTML;
 * - quote, list, heading and table markup goes; each line stays a line;
 * - mention tokens lose their id: `<@userId>` gives `@` (the name is not known here, and an id is
 *   not a word anyone searches), `<!here>` gives `@here`; inside code they stay as written.
 *   An answer that shows the text to a reader passes `mentionName` to get `@Name` instead
 *   (UL-846); the stored column never does, so a rename cannot leave an old name in it.
 *
 * Why not the renderer's own parser (`mdast-util-from-markdown` + GFM): it is superlinear on
 * crafted input, and this runs on every send and edit in the API process. Measured on a
 * 4000-character body: 4000 `>` take 2.8 s, `- ` ×2000 take 20 s, all of it blocking the event
 * loop. Every step here is a regular expression without nested ambiguity over one line, so the
 * whole pass stays linear in the body length. The price is a projection that can differ from
 * the rendered text on exotic Markdown; search tolerates that, the renderer stays the source of
 * truth for display.
 *
 * Lengths in the inline patterns are bounded, so a line of a few thousand unclosed `[` or `<` is
 * not scanned to its end from each of them. Table delimiter rows and code spans are recognised by
 * scanning, not by a regular expression: their natural patterns backtrack (a delimiter-row regex
 * took 7 s on one 4000-character line of spaces and a dash).
 *
 * Known limits, where a link address can stay in the text: nested brackets in a label, parentheses
 * inside an address, a link broken over two lines, a definition inside a quote or a list.
 *
 * Every place that writes `body` must write `bodyText` through this function.
 */
export function messagePlainText(body: string, { mentionName }: PlainTextOptions = {}): string {
  const lines: string[] = [];
  let fence: string | null = null;
  // A name is put in after all the markup steps, so that they cannot eat a part of it. Until then
  // one private-use character holds its place: one, like the `@` of the stored text, so that no
  // length limit below sees a difference, and one that the body does not have, so the body's own
  // characters stay as they are and none can point at a name.
  const names = new Map<string, string>();
  let candidate = PRIVATE_USE_FIRST;
  const placeholderFor = (name: string): string => {
    for (; candidate <= PRIVATE_USE_LAST; candidate += 1) {
      const placeholder = String.fromCharCode(candidate);
      if (body.includes(placeholder)) continue;
      candidate += 1;
      names.set(placeholder, `@${name}`);
      return placeholder;
    }
    return '@';
  };
  const mention =
    mentionName === undefined
      ? () => '@'
      : (_token: string, id: string) => {
          const name = mentionName(id.toLowerCase());
          return name === undefined ? '@' : placeholderFor(name);
        };
  for (const raw of body.split(/\r\n?|\n/)) {
    const line = raw.replace(QUOTE_PREFIX, '');
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      // Inside a code block: the code stays verbatim until a closing fence of the same character,
      // at least as long as the opening one (a fence is one character repeated).
      if (marker?.startsWith(fence)) {
        fence = null;
      } else {
        lines.push(line);
      }
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    lines.push(lineText(blockText(raw), mention));
  }
  const text = lines
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
  if (names.size === 0) return text;
  return text.replace(PRIVATE_USE, (character) => names.get(character) ?? character);
}

export interface PlainTextOptions {
  /**
   * The name to show for a mentioned user id (lower-cased), or `undefined` for a person the reader
   * must not be told about, who stays a bare `@`.
   */
  mentionName?: (userId: string) => string | undefined;
}

type MentionReplacer = (token: string, id: string) => string;

/** The private use area of the BMP: 6400 characters, more than a message body can hold. */
const PRIVATE_USE_FIRST = 0xe000;
const PRIVATE_USE_LAST = 0xf8ff;
const PRIVATE_USE = /[\uE000-\uF8FF]/g;

/** `>` quote markers at the start of a line, nested or not. */
const QUOTE_PREFIX = /^(?:[ \t]*>)+[ \t]?/;
/** A code fence line: three or more backticks or tildes, an optional info string. */
const FENCE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})[^`]*$/;

/** Strips the block markup of one line: quotes, list markers, headings, rules, tables. */
function blockText(line: string): string {
  if (LINK_DEFINITION.test(line) || RULE.test(line) || SETEXT_UNDERLINE.test(line)) return '';
  if (isTableDelimiter(line)) return '';
  return line
    .replace(CONTAINER_PREFIX, '')
    .replace(TASK_BOX, '')
    .replace(HEADING, '')
    .replace(CLOSING_HASHES, '')
    .replace(/\|/g, ' ');
}

/**
 * `[ref]: https://… "title"` — a link definition, never shown. The whole line must be one:
 * `[TODO]: check the deploy` is a paragraph and stays.
 */
const LINK_DEFINITION =
  /^[ \t]{0,3}\[(?!\^)[^\]\n]{1,500}\]:[ \t]*\S+(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/;
/** `---`, `***`, `___` (spaces allowed between) — a thematic break. */
const RULE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
/** `===` or `---` under a setext heading. */
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
/** `| --- | :-: |` — the delimiter row of a table: every cell is dashes with optional colons. */
function isTableDelimiter(line: string): boolean {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').every((cell) => TABLE_DELIMITER_CELL.test(cell.trim()));
}
const TABLE_DELIMITER_CELL = /^:?-+:?$/;
/** Quote and list markers at the start of a line, nested in any order. */
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)))+[ \t]*/;
/** `[ ]` / `[x]` of a task list item. */
const TASK_BOX = /^\[[ xX]\][ \t]+/;
const HEADING = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/;
const CLOSING_HASHES = /[ \t]+#+[ \t]*$/;

/**
 * The inline text of one line: code spans keep their code verbatim (only the backticks go), the
 * rest loses its inline markup. A span opens with a run of backticks and closes with the next run
 * of the same length; a run with no partner is literal. One pass over the runs, so it is linear.
 */
function lineText(line: string, mention: MentionReplacer): string {
  const runs = [...line.matchAll(/`+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    length: match[0].length,
    /** The next run of the same length, the span's closing run if this one opens a span. */
    next: null as { start: number; end: number } | null,
  }));
  // Links every run to the next one of the same length, in one pass from the end.
  const lastByLength = new Map<number, (typeof runs)[number]>();
  for (const run of runs.toReversed()) {
    run.next = lastByLength.get(run.length) ?? null;
    lastByLength.set(run.length, run);
  }
  const parts: string[] = [];
  let textStart = 0;
  for (const run of runs) {
    // A run inside a span already taken is code, and an unpaired run is literal markup.
    if (run.start < textStart || run.next === null) continue;
    parts.push(
      inlineText(line.slice(textStart, run.start), mention),
      line.slice(run.end, run.next.start),
    );
    textStart = run.next.end;
  }
  parts.push(inlineText(line.slice(textStart), mention));
  return parts.join('');
}

/** Strips the inline markup of text outside code spans: images, links, HTML, emphasis, escapes. */
function inlineText(line: string, mention: MentionReplacer): string {
  return line
    .replace(ESCAPE, '$1')
    .replace(MENTION_PATTERN, mention)
    .replace(HERE_MENTION, '@here')
    .replace(IMAGE, '$1')
    .replace(INLINE_LINK, '$1')
    .replace(REFERENCE_LINK, '$1')
    .replace(FOOTNOTE_REFERENCE, '')
    .replace(AUTOLINK, '$1')
    .replace(HTML_TAG, '')
    .replace(/`+/g, '')
    .replace(/\*+|~~+/g, '')
    .replace(EMPHASIS_UNDERSCORE, '');
}

/** `<!here>`: everyone who reads the channel (UL-235). */
const HERE_MENTION = /<!here>/g;
/** `![alt](src "title")` gives its alt text. */
const IMAGE = /!\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g;
/** `[label](href "title")` gives its label. */
const INLINE_LINK = /\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g;
/** `[label][ref]` and `[label][]` give their label. */
const REFERENCE_LINK = /\[([^\]\n]{0,500})\]\[[^\]\n]{0,500}\]/g;
/** `[^1]` — a footnote marker; the note itself is a line of its own and stays. */
const FOOTNOTE_REFERENCE = /\[\^[^\]\s]{1,100}\](?::[ \t]*)?/g;
/** `<https://x.y>` gives the URL it shows. */
const AUTOLINK = /<((?:https?|mailto):[^<>\s]{1,2000})>/g;
/** An HTML open, close or self-closing tag, or a comment. */
const HTML_TAG = /<\/?[A-Za-z][A-Za-z0-9-]{0,30}(?:\s[^<>\n]{0,500})?\/?>|<!--[^\n]{0,1000}?-->/g;
/** `_` that opens or closes emphasis: not between two letters or digits. */
const EMPHASIS_UNDERSCORE = /(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu;
/** A backslash escape of ASCII punctuation: the backslash goes, the character is left to the steps after it. */
const ESCAPE = /\\([!-/:-@[-`{-~])/g;
