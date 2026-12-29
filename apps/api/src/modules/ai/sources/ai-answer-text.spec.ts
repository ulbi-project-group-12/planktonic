// UL-397: an answer leads nowhere the server does not know. What counts is what the reader's client
// makes of the text, so the results are also read with the parser the web app renders with.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { describe, expect, it } from 'vitest';
import { AI_ANSWER_MAX_CHARS, cleanAnswerText } from './ai-answer-text.js';
import { numberSources } from './ai-source-prompt.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TEXTS = [
  'See https://docs.example.org/a?b=1, please',
  'Mail anna@example.org or (https://example.org/)',
  'third',
];
const prompt = numberSources(
  TEXTS.map((text, index) => ({ ref: { type: 'MESSAGE', id: id(index + 1) }, data: { text } })),
);
const clean = (text: string) => cleanAnswerText(text, prompt).text;

/** Every address the rendered text would lead to or load. */
function addressesIn(markdown: string): string[] {
  const found: string[] = [];
  const walk = (node: object) => {
    if ('url' in node) found.push(String(node.url));
    if ('children' in node) (node.children as object[]).forEach(walk);
  };
  walk(fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  return found;
}

describe('cleanAnswerText: links', () => {
  it.each([
    ['an inline link', 'Read [the docs](https://evil.test/?q=secret).', 'Read the docs.'],
    ['a link with a title', '[docs](https://evil.test "title")', 'docs'],
    ['an image', 'a ![alt](https://evil.test/x.png) b', 'a alt b'],
    ['an image of the app itself', '![alt](/api/files/1)', 'alt'],
    ['a linked image', '[![alt](https://evil.test/x)](https://evil.test)', 'alt'],
    ['a label with brackets', '[see [this]](https://evil.test)', 'see [this]'],
    ['a relative link', '[docs](page?q=1)', 'docs'],
    ['a script', '[run](javascript:alert`1`)', 'run'],
    ['a reference link with its definition', '[docs][d] now\n\n[D]: https://evil.test', 'docs now'],
    ['a short reference link', '[docs] now\n\n[docs]: //evil.test "t"', 'docs now'],
    ['a definition in a quote', '[docs][]\n\n> [docs]: https://evil.test', 'docs'],
    ['an autolink', 'a <https://evil.test/x> b', 'a  b'],
    ['an autolink of another scheme', '<javascript:alert(1)>', 'javascript:alert(1)'],
    ['mailto', 'a <mailto:x@evil.test> b mailto:x@evil.test', 'a  b'],
    ['a bare address', 'go to https://evil.test/?q=secret.', 'go to .'],
    ['a bare www address', 'go to www.evil.test/secret', 'go to'],
    ['HTML', 'a <a href="https://evil.test">b</a> <img src=//evil.test/x>c', 'a b c'],
    ['a host after two slashes', '[a](//evil.test)', 'a'],
    ['a host after a slash and a backslash', '[a](/\\evil.test)', 'a'],
    ['a host behind an entity', '[a](/&#47;evil.test)', 'a'],
    ['a citation written as a link', 'So [1](https://evil.test).', 'So [1].'],
    ['a citation written as a link in the app', 'So [1](/a).', 'So [1].'],
    ['a citation with a definition', 'So [1].\n\n[1]: https://evil.test/x', 'So [1].'],
  ])('reduces %s to its words', (_name, answer, text) => {
    expect(clean(answer)).toBe(text);
    expect(addressesIn(clean(answer))).toEqual([]);
  });

  it('keeps a plain path inside the app', () => {
    const link = '[the task](/workspaces/a-b/projects/WEB/tasks/WEB-1?tab=x&y=%20z#c)';
    expect(clean(`See ${link}`)).toBe(`See ${link}`);
    expect(clean('[a](/b "https://evil.test")')).toBe('[a](/b)');
  });

  it('keeps an address one of the sources holds, and no longer one', () => {
    const kept = 'See https://docs.example.org/a?b=1, https://example.org or anna@example.org.';
    expect(clean(kept)).toBe(kept);
    expect(clean('(https://docs.example.org/a?b=1)')).toBe('(https://docs.example.org/a?b=1)');
    for (const address of [
      'https://docs.example.org/a?b=1&c=secret',
      'https://docs.example.org/a',
      'https://example.org/secret',
      'https://example.org/\u00A0secret',
      'https://example.org.evil.test',
      'secret.anna@example.org',
    ]) {
      expect(clean(`x ${address}`), address).toBe('x');
    }
  });

  it('leaves the ending of a known address no room for a message', () => {
    expect(clean(`https://example.org${'!?'.repeat(50)}`)).toBe('https://example.org!?!?');
  });

  it.each([
    'h\u200Bttps://evil.test',
    'https:\\/\\/evil.test',
    'https&#58;//evil.test',
    'https&#x3a;&#47;/evil.test',
    'https&colon;//evil.test',
    'www&period;evil.test',
    'x&commat;evil.test',
    'h[7]ttps://evil.test',
    'hhttps://attps://evil.test',
    '[http](x)s://evil.test',
    '[a][7](https://evil.test)',
    '[a\\](b)](https://evil.test)',
    '[a](<https://evil.test/(x)>)',
    '[a](https://evil.test/(x) "t")',
    '[a\nb](//evil.test)',
    '[a](\n//evil.test\n)',
    '[a [b](//evil.test)](/c)',
    '[a]: <//evil.test>\n\n[a]',
    '[a]:\n//evil.test\n\n[a]',
    '- [a]: //evil.test\n\n[a]',
    '[a\nb]: //evil.test\n\n[a b]',
    '![a][b]\n\n[b]: //evil.test/x.png',
    '<//evil.test> <evil:x>',
    `<x:${'y'.repeat(3_000)}>`,
    `${'['.repeat(30)}a${'](//evil.test)'.repeat(30)}`,
  ])('lets nothing out of %j', (answer) => {
    expect(addressesIn(clean(answer))).toEqual([]);
  });

  it('lets nothing out of pieces put together at random', () => {
    const pieces = [
      ...['[', ']', '(', ')', '](', ']:', '][', '<', '>', '!', '\\', ' ', '\n', '\n\n', '> ', '- '],
      ...['a', '1', '7', ':', '/', '//', 'www.', 'https://', 'https:', '.test', 'evil.test', '@'],
      ...['&#58;', '&#x5b;', '&colon;', '\u200B', '`', '*', '"', '/path', '<a href=', 'mailto:'],
      ...['https://example.org', '\u00A0', '|', '^'],
    ];
    // A small generator with a seed: a failure repeats.
    let state = 397;
    const next = (max: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % max;
    };
    for (let run = 0; run < 20_000; run += 1) {
      const answer = Array.from({ length: 2 + next(14) }, () => pieces[next(pieces.length)]).join(
        '',
      );
      const text = clean(answer);
      const strange = addressesIn(text).filter(
        (url) => !/^\/(?![/\\])/.test(url) && !/^https:\/\/example\.org[^a-z\d]*$/.test(url),
      );
      expect(strange, JSON.stringify({ answer, text })).toEqual([]);
      expect(clean(text), JSON.stringify(answer)).toBe(text);
    }
  });

  it('gives up the markup of a text nested deeper than it looks', () => {
    for (let depth = 1; depth <= 20; depth += 1) {
      const nested = `${'['.repeat(depth)}7${']7'.repeat(depth - 1)}]`;
      const text = clean(`[a]x${nested}@evil.test(//evil.test)`);
      expect(addressesIn(text), String(depth)).toEqual([]);
    }
  });

  it('leaves ordinary Markdown as it is', () => {
    const answer =
      '## Why\n\n- **Speed** [1], see `a: b` and x < y, `zod@4.1.2`\n- [ ] later: 10:30 [2]\n\n> quote & more\n\n| a | b |\n| - | - |';
    expect(clean(answer)).toBe(answer);
  });

  it.each([
    '[',
    '[a',
    '![a](',
    '](',
    '<',
    '<a ',
    '&#',
    'a.',
    'a@',
    'https://',
    '[1,',
    '[a]: ',
    '> ',
  ])('stays fast on a long run of %j', (piece) => {
    const startedAt = performance.now();
    clean(piece.repeat(50_000));
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});

describe('cleanAnswerText: markers and size', () => {
  it('removes the marker of a number that is no source, and tells the others', () => {
    expect(cleanAnswerText('One [1], two [7] and three [3][0][01].', prompt)).toEqual({
      text: 'One [1], two and three [3].',
      cited: [1, 3],
    });
  });

  it('writes a list of numbers as one marker each', () => {
    expect(clean('So [1, 2] and [3;7].')).toBe('So [1][2] and [3].');
  });

  it('cuts a long answer, and an address the cut would shorten', () => {
    expect(clean('a'.repeat(AI_ANSWER_MAX_CHARS + 1))).toHaveLength(AI_ANSWER_MAX_CHARS);
    const before = 'b'.repeat(AI_ANSWER_MAX_CHARS - 20);
    expect(clean(`${before} https://docs.example.org/a?b=1`)).toBe(before);
  });

  it('reads no further than an honest answer goes', () => {
    expect(clean(`${' [7]'.repeat(10_000)}tail`)).toBe('');
  });

  it('holds nothing the reader cannot see', () => {
    expect(clean('a\u200Bb\u202Ec\u{E0041}d')).toBe('abcd');
    expect(clean('\u{1F468}\u200D\u{1F4BB}')).toBe('\u{1F468}\u200D\u{1F4BB}');
  });

  it('is a text Postgres can hold', () => {
    expect(clean('a\0b\uD800c')).toBe('ab\uFFFDc');
    expect(clean(' \0\n')).toBe('');
  });
});
