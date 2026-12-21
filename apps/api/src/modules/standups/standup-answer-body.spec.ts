import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { describe, expect, it, vi } from 'vitest';
import { standupAnswerBody } from './standup-answer-body.js';

const questions = [
  { id: 'a', text: 'What did you do?' },
  { id: 'b', text: 'What is next?' },
  { id: 'c', text: 'What is *blocking*\nyou?' },
];

// The real parser, watched: a long answer must not reach it.
vi.mock('mdast-util-from-markdown', { spy: true });

interface Node {
  type: string;
  value?: string;
  children?: Node[];
}

const parse = (body: string): Node[] =>
  (
    fromMarkdown(body, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }) as unknown as Node
  ).children ?? [];

/** What a reader sees of a node: raw HTML and definitions show nothing. */
function shownText(node: Node): string {
  if (node.type === 'html' || node.type === 'definition') return '';
  return (node.value ?? '') + (node.children ?? []).map(shownText).join('');
}

/** Each answer in a quote of its own, under its question, with something to read in it. */
function expectContained(texts: string[]) {
  const answers = texts.map((text, index) => ({ questionId: questions[index]!.id, text }));
  const body = standupAnswerBody(questions, answers);

  const blocks = parse(body);

  expect(
    blocks.map((block) => block.type),
    body,
  ).toEqual(texts.flatMap(() => ['paragraph', 'blockquote']));
  for (const [index, block] of blocks.entries()) {
    expect(shownText(block).trim(), body).not.toBe('');
    if (index % 2 === 0) expect(block.children?.map((child) => child.type)).toEqual(['strong']);
  }
}

const hostile = [
  '```\ncode',
  '~~~~ts\ncode\n~~~',
  '- ```\n  code\n  ```',
  '- ```\ncode',
  '> ```',
  '<script>',
  '<script>alert(1)',
  '<!-- note',
  '<!-- note -->',
  '<pre>',
  '- <div>',
  '#',
  '>',
  '1.',
  '-',
  '---',
  '- - -',
  '=',
  '***',
  '```',
  '[x]: https://example.com',
  '[^1]: note',
  '[](https://example.com)',
  '&',
  '|---|',
  '    indented',
  'text\n---',
  '2. next',
  '- 1. ```*!--',
  '~~~ secret',
  '~~~`a',
  '[\na]:`',
];

describe('standupAnswerBody (UL-373)', () => {
  it('lists the answered questions in the order asked and leaves the others out', () => {
    const body = standupAnswerBody(questions, [
      { questionId: 'c', text: 'Nothing' },
      { questionId: 'a', text: 'Closed WEB-123\nhttps://github.com/o/r/pull/1' },
    ]);

    expect(body).toBe(
      '**What did you do?**\n\n> Closed WEB-123\n> https://github.com/o/r/pull/1\n\n' +
        '**What is \\*blocking\\* you?**\n\n> Nothing',
    );
  });

  it.each(hostile)('keeps %j inside its own answer, and shows it', (text) => {
    expectContained([text, 'WEB-1', text]);
  });

  it('keeps any mix of markers inside its own answer', () => {
    const pieces = ['```', '~~~', '- ', '> ', '1. ', '#', '<', '!--', 'script', '>', '[', ']:'];
    pieces.push(' ', '    ', '\n', '\n\n', '*', '_', '`', '|', '=', '-', 'a');
    // A fixed seed: the same 300 mixes on every run.
    let seed = 373;
    const random = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const mix = () =>
      Array.from({ length: 1 + random(12) }, () => pieces[random(pieces.length)])
        .join('')
        .trim() || '-';

    for (let round = 0; round < 300; round += 1) expectContained([mix(), mix(), mix()]);
  });

  it.each(['<@019a8f00-0000-7000-8000-000000000501> helped', 'see <https://example.com>'])(
    'leaves %j as written',
    (text) => {
      expect(standupAnswerBody(questions, [{ questionId: 'a', text }])).toBe(
        `**What did you do?**\n\n> ${text}`,
      );
    },
  );

  it.each(['-\t', '- ', '> ', '>', '1. ', '*a', '[', '<a '])(
    'does not parse a long answer of %j, and keeps it inside its own quote',
    (unit) => {
      const text = unit.repeat(2000 / unit.length).trim();
      vi.mocked(fromMarkdown).mockClear();

      const body = standupAnswerBody(questions, [{ questionId: 'a', text }]);

      expect(fromMarkdown).not.toHaveBeenCalled();
      expect(parse(body).map((block) => block.type)).toEqual(['paragraph', 'blockquote']);
    },
  );

  it.each(['\u00a0', '\u200b', '\ufeff'])('escapes HTML behind the invisible %j', (space) => {
    const body = standupAnswerBody(questions, [{ questionId: 'a', text: `x\n${space}<script>` }]);

    expect(body).toContain(`> ${space}\\<script>`);
  });

  it('shows `<!here>` alone as written', () => {
    expect(standupAnswerBody(questions, [{ questionId: 'a', text: '<!here>' }])).toBe(
      '**What did you do?**\n\n> <!here>',
    );
  });

  it('shows a linked image with no alt text literally', () => {
    const text = '[![](https://example.com/a.png)](https://example.org)';

    expect(standupAnswerBody(questions, [{ questionId: 'a', text }])).toContain('> \\[\\!\\[');
  });

  it('takes quotes nested as deep as a long answer can hold', () => {
    const text = `${'>'.repeat(1990)}a`;

    expect(() => standupAnswerBody(questions, [{ questionId: 'a', text }])).not.toThrow();
  });

  it('leaves code as written', () => {
    const text = '```html\n<div>\n```';

    expect(standupAnswerBody(questions, [{ questionId: 'a', text }])).toBe(
      '**What did you do?**\n\n> ```html\n> <div>\n> ```',
    );
  });
});
