export type MarkdownFormat = 'bold' | 'list' | 'link' | 'code';

/**
 * Applies a Markdown formatting action to a text selection without touching the DOM.
 * Returns the new value and the selection range to restore after the update.
 */
export function applyMarkdownFormat(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  format: MarkdownFormat,
): { value: string; selectionStart: number; selectionEnd: number } {
  const before = value.slice(0, selectionStart);
  const selected = value.slice(selectionStart, selectionEnd);
  const after = value.slice(selectionEnd);

  switch (format) {
    case 'bold': {
      const marker = '**';
      const nextValue = `${before}${marker}${selected}${marker}${after}`;
      return {
        value: nextValue,
        selectionStart: selectionStart + marker.length,
        selectionEnd: selectionStart + marker.length + selected.length,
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
        const open = `${needsLeadingNewline ? '\n' : ''}\`\`\`\n`;
        const close = `${selected.endsWith('\n') ? '' : '\n'}\`\`\`${needsTrailingNewline ? '\n' : ''}`;
        const nextValue = `${before}${open}${selected}${close}${after}`;
        return {
          value: nextValue,
          selectionStart: selectionStart + open.length,
          selectionEnd: selectionStart + open.length + selected.length,
        };
      }
      const marker = '`';
      const nextValue = `${before}${marker}${selected}${marker}${after}`;
      return {
        value: nextValue,
        selectionStart: selectionStart + marker.length,
        selectionEnd: selectionStart + marker.length + selected.length,
      };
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
