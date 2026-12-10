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
 * - `@mentions` are plain text in the body, so they stay as typed.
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
 * not scanned to its end from each of them.
 *
 * Every place that writes `body` must write `bodyText` through this function.
 */
export function messagePlainText(body: string): string {
  const lines: string[] = [];
  let fence: string | null = null;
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
    lines.push(inlineText(blockText(raw)));
  }
  return lines
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

/** `>` quote markers at the start of a line, nested or not. */
const QUOTE_PREFIX = /^(?:[ \t]*>)+[ \t]?/;
/** A code fence line: three or more backticks or tildes, an optional info string. */
const FENCE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})[^`]*$/;

/** Strips the block markup of one line: quotes, list markers, headings, rules, tables. */
function blockText(line: string): string {
  if (LINK_DEFINITION.test(line) || RULE.test(line) || SETEXT_UNDERLINE.test(line)) return '';
  if (TABLE_DELIMITER.test(line)) return '';
  return line
    .replace(CONTAINER_PREFIX, '')
    .replace(TASK_BOX, '')
    .replace(HEADING, '')
    .replace(CLOSING_HASHES, '')
    .replace(/\|/g, ' ');
}

/** `[ref]: https://…` — a link definition, never shown. */
const LINK_DEFINITION = /^[ \t]{0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S+/;
/** `---`, `***`, `___` (spaces allowed between) — a thematic break. */
const RULE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
/** `===` or `---` under a setext heading. */
const SETEXT_UNDERLINE = /^[ \t]{0,3}(?:=+|-+)[ \t]*$/;
/** `| --- | :-: |` — the delimiter row of a table. */
const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/** Quote and list markers at the start of a line, nested in any order. */
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)))+[ \t]*/;
/** `[ ]` / `[x]` of a task list item. */
const TASK_BOX = /^\[[ xX]\][ \t]+/;
const HEADING = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/;
const CLOSING_HASHES = /[ \t]+#+[ \t]*$/;

/** Strips the inline markup of one line: images, links, HTML, code spans, emphasis, escapes. */
function inlineText(line: string): string {
  return line
    .replace(ESCAPE, '$1')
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
