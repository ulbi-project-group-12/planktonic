export type MarkdownFormat = 'bold' | 'list' | 'link' | 'code';

export interface MarkdownFormatResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  /** The action removed existing markers instead of adding new ones (bold, inline code). */
  unwrapped?: boolean;
}

/**
 * Whether the marker run that ends `before` opens a span rather than closing an earlier one:
 * inline spans do not cross a blank line, so count the runs of exactly this length in the
 * current paragraph; an odd count means the last one is still open. This keeps
 * `**one**gap**two**` with `gap` selected from losing the markers of its neighbours.
 */
function endsWithOpener(before: string, marker: string): boolean {
  const paragraph = before.slice(before.lastIndexOf('\n\n') + 1);
  const char = marker.startsWith('`') ? '`' : '\\*';
  const runs = paragraph.match(new RegExp(`${char}+`, 'g')) ?? [];
  return runs.filter((run) => run.length === marker.length).length % 2 === 1;
}

/**
 * Inline code spans of the text as `[start, end)` ranges, delimiters included. A backtick run
 * opens a span only when a later run of exactly the same length closes it; otherwise it is
 * literal text (CommonMark 0.31.2, code spans). Spans do not cross a blank line.
 */
function codeSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  const runs = [...text.matchAll(/`+/g)].map((m) => ({ index: m.index, length: m[0].length }));
  let i = 0;
  while (i < runs.length) {
    const open = runs[i];
    if (!open) break;
    const closeAt = runs.findIndex((run, j) => j > i && run.length === open.length);
    const close = runs[closeAt];
    if (!close || text.slice(open.index, close.index).includes('\n\n')) {
      i += 1;
      continue;
    }
    spans.push([open.index, close.index + close.length]);
    i = closeAt + 1;
  }
  return spans;
}

/** Blanks out inline code spans (keeping offsets) so literal markers inside them are ignored. */
function maskCodeSpans(text: string): string {
  let masked = text;
  for (const [start, end] of codeSpans(text)) {
    masked = `${masked.slice(0, start)}${' '.repeat(end - start)}${masked.slice(end)}`;
  }
  return masked;
}

/**
 * Removes inline markers that sit right around the selection, so pressing the same button
 * twice undoes it. `exact` guards against a longer run of the marker character (`**` inside
 * a fenced block, or `` `x` `` inside a ``` fence). Markers inside inline code are literal
 * text, so code spans are masked before the markers are matched and counted.
 */
function unwrapInline(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  marker: string,
): MarkdownFormatResult | null {
  const masked = maskCodeSpans(value);
  const before = masked.slice(0, selectionStart);
  const after = masked.slice(selectionEnd);
  const selected = value.slice(selectionStart, selectionEnd);
  const char = marker[0] ?? '';
  const exactBefore = before.endsWith(marker) && !before.slice(0, -marker.length).endsWith(char);
  const exactAfter = after.startsWith(marker) && !after.slice(marker.length).startsWith(char);
  if (!exactBefore || !exactAfter || !endsWithOpener(before, marker)) return null;
  const outerBefore = value.slice(0, selectionStart);
  const outerAfter = value.slice(selectionEnd);
  const start = selectionStart - marker.length;
  return {
    value: `${outerBefore.slice(0, -marker.length)}${selected}${outerAfter.slice(marker.length)}`,
    selectionStart: start,
    selectionEnd: start + selected.length,
    unwrapped: true,
  };
}

/** Length of the longest run of backticks in the text (0 when there is none). */
function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

function trailingBackticks(text: string): number {
  return /`*$/.exec(text)?.[0].length ?? 0;
}

function leadingBackticks(text: string): number {
  return /^`*/.exec(text)?.[0].length ?? 0;
}

/**
 * Removes an inline code span that sits right around the selection: a backtick run of the same
 * length on both sides that opens and closes one span, optionally padded with one space (the
 * padding added when the code starts or ends with a backtick, or with a space on both sides).
 */
function unwrapCode(
  before: string,
  selected: string,
  after: string,
  selectionStart: number,
): MarkdownFormatResult | null {
  for (const pad of ['', ' ']) {
    if (pad !== '' && !(before.endsWith(pad) && after.startsWith(pad))) continue;
    const outerBefore = before.slice(0, before.length - pad.length);
    const outerAfter = after.slice(pad.length);
    const ticks = trailingBackticks(outerBefore);
    if (ticks === 0 || leadingBackticks(outerAfter) !== ticks) continue;
    if (!endsWithOpener(outerBefore, '`'.repeat(ticks))) continue;
    const cut = ticks + pad.length;
    const start = selectionStart - cut;
    return {
      value: `${before.slice(0, -cut)}${selected}${after.slice(cut)}`,
      selectionStart: start,
      selectionEnd: start + selected.length,
      unwrapped: true,
    };
  }
  return null;
}

/**
 * Whether inline code needs a space of padding on each side: when it starts or ends with a
 * backtick, or when it has a space on both edges and is not made only of spaces (CommonMark
 * strips one space from each side then, but keeps all-space content as is).
 */
function needsCodePad(code: string): boolean {
  if (code.startsWith('`') || code.endsWith('`')) return true;
  return code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code);
}

/** The visible content of a code span: delimiters removed, one padding space stripped. */
function codeSpanContent(span: string): string {
  const ticks = leadingBackticks(span);
  const inner = span.slice(ticks, span.length - ticks);
  return inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)
    ? inner.slice(1, -1)
    : inner;
}

/**
 * Wraps the selection in inline code. A code span that touches the selection is merged into
 * it under one delimiter: wrapping `gap` in `` `one`gap`two` `` separately would let the first
 * backtick close at the last one and show the inner delimiters as code.
 */
function wrapCode(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): MarkdownFormatResult {
  let from = selectionStart;
  let to = selectionEnd;
  let head = '';
  let tail = '';
  for (const [start, end] of codeSpans(value)) {
    if (end === selectionStart && start < selectionStart) {
      from = start;
      head = codeSpanContent(value.slice(start, end));
    } else if (start === selectionEnd && end > selectionEnd) {
      to = end;
      tail = codeSpanContent(value.slice(start, end));
    }
  }
  const selected = value.slice(selectionStart, selectionEnd);
  const code = `${head}${selected}${tail}`;
  // A code span is closed by a backtick run of the same length, so the delimiter is longer
  // than any run inside.
  const marker = '`'.repeat(longestBacktickRun(code) + 1);
  const pad = needsCodePad(code) ? ' ' : '';
  const open = `${marker}${pad}`;
  const start = from + open.length + head.length;
  return {
    value: `${value.slice(0, from)}${open}${code}${pad}${marker}${value.slice(to)}`,
    selectionStart: start,
    selectionEnd: start + selected.length,
  };
}

/**
 * Applies a Markdown formatting action to a text selection without touching the DOM.
 * Returns the new value and the selection range to restore after the update.
 */
export function applyMarkdownFormat(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  format: MarkdownFormat,
): MarkdownFormatResult {
  const before = value.slice(0, selectionStart);
  const selected = value.slice(selectionStart, selectionEnd);
  const after = value.slice(selectionEnd);

  switch (format) {
    case 'bold': {
      const marker = '**';
      const unwrapped = unwrapInline(value, selectionStart, selectionEnd, marker);
      if (unwrapped) return unwrapped;
      // `** text**` is not bold in CommonMark: keep edge spaces outside the markers.
      const core = selected.trim();
      if (core === '') {
        const nextValue = `${before}${marker}${selected}${marker}${after}`;
        return {
          value: nextValue,
          selectionStart: selectionStart + marker.length,
          selectionEnd: selectionStart + marker.length + selected.length,
        };
      }
      const lead = selected.length - selected.trimStart().length;
      const coreStart = selectionStart + lead;
      const nextValue = `${value.slice(0, coreStart)}${marker}${core}${marker}${value.slice(coreStart + core.length)}`;
      return {
        value: nextValue,
        selectionStart: coreStart + marker.length,
        selectionEnd: coreStart + marker.length + core.length,
      };
    }
    case 'link': {
      if (selected === '') {
        const nextValue = `${before}[]()${after}`;
        const cursor = selectionStart + 1;
        return { value: nextValue, selectionStart: cursor, selectionEnd: cursor };
      }
      const nextValue = `${before}[${selected}]()${after}`;
      const cursor = selectionStart + selected.length + 3;
      return { value: nextValue, selectionStart: cursor, selectionEnd: cursor };
    }
    case 'code': {
      if (selected.includes('\n')) {
        const needsLeadingNewline = before !== '' && !before.endsWith('\n');
        const needsTrailingNewline = after !== '' && !after.startsWith('\n');
        // The fence must be longer than any backtick run inside, or an inner ``` closes it early.
        const fence = '`'.repeat(Math.max(3, longestBacktickRun(selected) + 1));
        const open = `${needsLeadingNewline ? '\n' : ''}${fence}\n`;
        const close = `${selected.endsWith('\n') ? '' : '\n'}${fence}${needsTrailingNewline ? '\n' : ''}`;
        const nextValue = `${before}${open}${selected}${close}${after}`;
        return {
          value: nextValue,
          selectionStart: selectionStart + open.length,
          selectionEnd: selectionStart + open.length + selected.length,
        };
      }
      const unwrapped = unwrapCode(before, selected, after, selectionStart);
      if (unwrapped) return unwrapped;
      return wrapCode(value, selectionStart, selectionEnd);
    }
    case 'list': {
      if (selected === '') {
        const lineStart = before.lastIndexOf('\n') + 1;
        const nextValue = `${value.slice(0, lineStart)}- ${value.slice(lineStart)}`;
        const cursor = selectionStart + 2;
        return { value: nextValue, selectionStart: cursor, selectionEnd: cursor };
      }
      // Expand the range to the boundaries of the first and last touched lines
      // so partial line selections are formatted as a list of whole lines.
      const lineStart = selectionStart === 0 ? 0 : value.lastIndexOf('\n', selectionStart - 1) + 1;
      const lineEnd = value.indexOf('\n', selectionEnd - 1);
      const segmentEnd = lineEnd === -1 ? value.length : lineEnd;
      const segment = value.slice(lineStart, segmentEnd);
      const lines = segment.split('\n');
      const replacement = lines.map((line) => `- ${line}`).join('\n');
      const nextValue = `${value.slice(0, lineStart)}${replacement}${value.slice(segmentEnd)}`;
      return {
        value: nextValue,
        selectionStart: selectionStart + 2,
        selectionEnd: selectionEnd + 2 * lines.length,
      };
    }
  }
}
