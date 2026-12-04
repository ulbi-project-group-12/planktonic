import { describe, expect, it } from 'vitest';
import { applyMarkdownFormat } from './markdown-format';

describe('applyMarkdownFormat', () => {
  it('wraps a single-line selection in bold markers and keeps it selected', () => {
    const result = applyMarkdownFormat('Hello world', 6, 11, 'bold');
    expect(result.value).toBe('Hello **world**');
    expect(result.selectionStart).toBe(8);
    expect(result.selectionEnd).toBe(13);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('world');
  });

  it('inserts bold markers with the cursor between them when nothing is selected', () => {
    const result = applyMarkdownFormat('Hello ', 6, 6, 'bold');
    expect(result.value).toBe('Hello ****');
    expect(result.selectionStart).toBe(8);
    expect(result.selectionEnd).toBe(8);
  });

  it('turns selected text into a link and places the cursor in the url position', () => {
    const result = applyMarkdownFormat('See docs', 4, 8, 'link');
    expect(result.value).toBe('See [docs]()');
    expect(result.selectionStart).toBe(11);
    expect(result.selectionEnd).toBe(11);
  });

  it('inserts empty link markup with the cursor inside the brackets', () => {
    const result = applyMarkdownFormat('See ', 4, 4, 'link');
    expect(result.value).toBe('See []()');
    expect(result.selectionStart).toBe(5);
    expect(result.selectionEnd).toBe(5);
  });

  it('wraps a single-line selection in inline code backticks', () => {
    const result = applyMarkdownFormat('Use const', 4, 9, 'code');
    expect(result.value).toBe('Use `const`');
    expect(result.selectionStart).toBe(5);
    expect(result.selectionEnd).toBe(10);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('const');
  });

  it('inserts inline code backticks with the cursor between them when nothing is selected', () => {
    const result = applyMarkdownFormat('Use ', 4, 4, 'code');
    expect(result.value).toBe('Use ``');
    expect(result.selectionStart).toBe(5);
    expect(result.selectionEnd).toBe(5);
  });

  it('wraps a multi-line selection in a fenced code block and keeps it selected', () => {
    const result = applyMarkdownFormat('line1\nline2', 0, 11, 'code');
    expect(result.value).toBe('```\nline1\nline2\n```');
    expect(result.selectionStart).toBe(4);
    expect(result.selectionEnd).toBe(15);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('line1\nline2');
  });

  it('separates a fenced code block from surrounding text with newlines', () => {
    const result = applyMarkdownFormat('intro\nline1\nline2\noutro', 6, 17, 'code');
    expect(result.value).toBe('intro\n```\nline1\nline2\n```\noutro');
    expect(result.selectionStart).toBe(10);
    expect(result.selectionEnd).toBe(21);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('line1\nline2');
  });

  it('adds a trailing newline to a fenced code block when text follows on the same line', () => {
    const result = applyMarkdownFormat('a\nb', 0, 3, 'code');
    expect(result.value).toBe('```\na\nb\n```');
    expect(result.selectionStart).toBe(4);
    expect(result.selectionEnd).toBe(7);
  });

  it('adds list markers to each selected line', () => {
    const result = applyMarkdownFormat('one\ntwo\nthree', 0, 13, 'list');
    expect(result.value).toBe('- one\n- two\n- three');
    expect(result.selectionStart).toBe(2);
    expect(result.selectionEnd).toBe(19);
  });

  it('expands a partial multi-line selection to whole lines before making a list', () => {
    const result = applyMarkdownFormat('first\nsecond', 2, 8, 'list');
    expect(result.value).toBe('- first\n- second');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toContain('rst');
  });

  it('adds a list marker to the current line when nothing is selected', () => {
    const result = applyMarkdownFormat('Hello\nworld', 9, 9, 'list');
    expect(result.value).toBe('Hello\n- world');
    expect(result.selectionStart).toBe(11);
    expect(result.selectionEnd).toBe(11);
  });

  it('does not change text outside the selection', () => {
    const result = applyMarkdownFormat('abc def ghi', 4, 7, 'bold');
    expect(result.value).toBe('abc **def** ghi');
    expect(result.value.slice(0, 4)).toBe('abc ');
    expect(result.value.slice(11)).toBe(' ghi');
  });

  it('handles an empty initial value for bold', () => {
    const result = applyMarkdownFormat('', 0, 0, 'bold');
    expect(result.value).toBe('****');
    expect(result.selectionStart).toBe(2);
    expect(result.selectionEnd).toBe(2);
  });

  it('handles an empty initial value for list', () => {
    const result = applyMarkdownFormat('', 0, 0, 'list');
    expect(result.value).toBe('- ');
    expect(result.selectionStart).toBe(2);
    expect(result.selectionEnd).toBe(2);
  });

  it('removes bold markers around the selection when bold is applied again', () => {
    const wrapped = applyMarkdownFormat('Hello world', 6, 11, 'bold');
    const result = applyMarkdownFormat(
      wrapped.value,
      wrapped.selectionStart,
      wrapped.selectionEnd,
      'bold',
    );
    expect(result).toEqual({
      value: 'Hello world',
      selectionStart: 6,
      selectionEnd: 11,
      unwrapped: true,
    });
  });

  it('removes empty bold markers when bold is pressed twice with no selection', () => {
    const first = applyMarkdownFormat('Hi ', 3, 3, 'bold');
    const result = applyMarkdownFormat(
      first.value,
      first.selectionStart,
      first.selectionEnd,
      'bold',
    );
    expect(result.value).toBe('Hi ');
    expect(result.selectionStart).toBe(3);
  });

  it('removes inline code backticks around the selection', () => {
    const result = applyMarkdownFormat('run `npm i` now', 5, 10, 'code');
    expect(result.value).toBe('run npm i now');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('npm i');
  });

  it('does not treat a longer marker run as the inline marker', () => {
    expect(applyMarkdownFormat('***x***', 3, 4, 'bold').value).toBe('*****x*****');
  });

  it('fences multi-line code that contains ``` with a longer fence', () => {
    const selected = 'see:\n```js\nx\n```';
    const result = applyMarkdownFormat(selected, 0, selected.length, 'code');
    expect(result.value).toBe(`\`\`\`\`\n${selected}\n\`\`\`\``);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe(selected);
  });

  it('keeps a ``` fence for multi-line code without backticks', () => {
    expect(applyMarkdownFormat('a\nb', 0, 3, 'code').value).toBe('```\na\nb\n```');
  });

  it('wraps inline code that contains a backtick in a longer delimiter', () => {
    const result = applyMarkdownFormat('a`b', 0, 3, 'code');
    expect(result.value).toBe('``a`b``');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('a`b');
  });

  it('pads inline code that starts or ends with a backtick and unwraps it again', () => {
    const wrapped = applyMarkdownFormat('`x`', 0, 3, 'code');
    expect(wrapped.value).toBe('`` `x` ``');
    expect(wrapped.value.slice(wrapped.selectionStart, wrapped.selectionEnd)).toBe('`x`');
    const result = applyMarkdownFormat(
      wrapped.value,
      wrapped.selectionStart,
      wrapped.selectionEnd,
      'code',
    );
    expect(result).toEqual({ value: '`x`', selectionStart: 0, selectionEnd: 3, unwrapped: true });
  });

  it('unwraps an inline code span with a longer delimiter', () => {
    const result = applyMarkdownFormat('``a`b``', 2, 5, 'code');
    expect(result.value).toBe('a`b');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('a`b');
  });

  it('does not unwrap the closing and opening markers of neighbouring spans', () => {
    const bold = applyMarkdownFormat('**one**gap**two**', 7, 10, 'bold');
    expect(bold.value).toBe('**one****gap****two**');
    expect(bold.unwrapped).toBeUndefined();
    const code = applyMarkdownFormat('`one`gap`two`', 5, 8, 'code');
    expect(code.value).toBe('`one``gap``two`');
    expect(code.unwrapped).toBeUndefined();
  });

  it('still unwraps a span that follows a closed one in the same paragraph', () => {
    expect(applyMarkdownFormat('**one** and **two**', 14, 17, 'bold').value).toBe(
      '**one** and two',
    );
    expect(applyMarkdownFormat('`one` and `two`', 11, 14, 'code').value).toBe('`one` and two');
  });

  it('keeps edge spaces outside the bold markers', () => {
    const result = applyMarkdownFormat('hello world', 0, 6, 'bold');
    expect(result.value).toBe('**hello** world');
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe('hello');
    const leading = applyMarkdownFormat('say  hi', 3, 7, 'bold');
    expect(leading.value).toBe('say  **hi**');
    expect(leading.value.slice(leading.selectionStart, leading.selectionEnd)).toBe('hi');
  });

  it('pads inline code with a space on both edges so the spaces survive', () => {
    const wrapped = applyMarkdownFormat('a x b', 1, 4, 'code');
    expect(wrapped.value).toBe('a`  x  `b');
    expect(wrapped.value.slice(wrapped.selectionStart, wrapped.selectionEnd)).toBe(' x ');
    const result = applyMarkdownFormat(
      wrapped.value,
      wrapped.selectionStart,
      wrapped.selectionEnd,
      'code',
    );
    expect(result.value).toBe('a x b');
    // One-sided or all-space selections need no pad.
    expect(applyMarkdownFormat(' x', 0, 2, 'code').value).toBe('` x`');
  });
});
