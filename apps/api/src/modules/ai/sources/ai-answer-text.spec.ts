// UL-397: an answer leads nowhere the server does not know. What counts is what the reader's client
// makes of the text, so the results are also read with the parser the web app renders with.
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { describe, expect, it } from 'vitest';
import { maskCode, unmaskCode } from './ai-answer-code.js';
import { AI_ANSWER_MAX_CHARS, cleanAnswerText, isAsMasked } from './ai-answer-text.js';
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

/** What the renderer makes of a text: where it leads or loads from, and the markers it shows. */
function rendered(markdown: string) {
  const addresses: string[] = [];
  let fenced = 0;
  const markers = { text: new Set<number>(), indented: new Set<number>() };
  const walk = (node: Nodes) => {
    if ('url' in node) addresses.push(node.url);
    const start = node.position?.start.offset ?? 0;
    const indented = node.type === 'code' && !/[`~]/.test(markdown.charAt(start));
    if (node.type === 'code' && !indented) fenced += 1;
    if (node.type === 'text' || indented) {
      for (const [, n] of node.value.matchAll(/\[([1-9]\d*)\]/g)) {
        markers[indented ? 'indented' : 'text'].add(Number(n));
      }
    }
    if ('children' in node) node.children.forEach(walk);
  };
  walk(fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  return { addresses, markers, fenced };
}
const addressesIn = (markdown: string) => rendered(markdown).addresses;

describe('cleanAnswerText: no link at all', () => {
  const text = (answer: string) => cleanAnswerText(answer, prompt, { inAppLinks: false }).text;

  it('takes the links inside the app away too', () => {
    const answer = 'See [it](/workspaces/a/channels/b) [1]';
    expect(clean(answer)).toBe(answer);
    expect(text(answer)).toBe('See it [1]');
    expect(text('See [it&#93;(/a) and [www](/a).evil.test')).toBe('See it and');
  });

  it('keeps no block of a list, whose links only the parser sees', () => {
    const answer = '- a\n  ```\n  code\n  ```';
    expect(clean(answer)).toBe(answer);
    expect(text(answer)).not.toContain('`');
  });
});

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
    'leak@evil\\-x.test',
    'leak@evil\\_x.test',
    'le\\+ak@evil\\.test',
    'leak@evil&lowbar;x.test',
    'leak@evil.&fjlig;',
    'x@x@evil.test',
    'x@evil.test@1',
    'h[7]ttps://evil.test',
    'hhttps://attps://evil.test',
    '[http](x)s://evil.test',
    '[a][7](https://evil.test)',
    '[a\\](b)](https://evil.test)',
    '[a](<https://evil.test/(x)>)',
    '*<```x@evil.test> ```',
    '<a.b`x@evil.test> `',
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
      ...['https://example.org', '\u00A0', '|', '^', '\\-', '\\_', '&lowbar;', '&fjlig;', 'x@'],
      ...[
        '``',
        '```',
        '\n```\n',
        '\n~~~\n',
        '~~~',
        '`https://evil.test`',
        '`a|b`',
        '`a]: //evil.test`',
        '    ',
        '1. ',
      ],
      ...[
        '\n| - | - |\n',
        '\n  ```\n',
        '\n```\u00A0\n',
        '&#96;',
        '[1]',
        '`a[2]`',
        '<!--',
        '<div>',
        '[7]',
        '\uE000',
      ],
    ];
    // A small generator with a seed: a failure repeats.
    let state = 397;
    const next = (max: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % max;
    };
    for (let run = 0; run < 600; run += 1) {
      const answer = Array.from({ length: 2 + next(14) }, () => pieces[next(pieces.length)]).join(
        '',
      );
      const { text, cited } = cleanAnswerText(answer, prompt);
      const { addresses, markers } = rendered(text);
      const strange = addresses.filter(
        (url) => !/^\/(?![/\\])/.test(url) && !/^https:\/\/example\.org[^a-z\d]*$/.test(url),
      );
      expect(strange, JSON.stringify({ answer, text })).toEqual([]);
      // What is shown as a marker is cited, and what is cited is no code (an indented block is
      // text). An escaped bracket makes no marker, though it looks like one.
      const uncited = /[\\&]/.test(text) ? [] : [...markers.text].filter((n) => !cited.includes(n));
      const inCode = cited.filter((n) => !markers.text.has(n) && !markers.indented.has(n));
      expect({ uncited, inCode }, JSON.stringify({ answer, text })).toEqual({
        uncited: [],
        inCode: [],
      });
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

  it('leaves entities and versions as they are', () => {
    const answer = 'zod@4.1.2 &lt;b&gt; &amp; &copy;';
    expect(clean(answer)).toBe(answer);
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
    'a@.1',
    'https://',
    '[1,',
    '[a]: ',
    '> ',
    '`a',
    '`a` ',
    '~~~a\n',
    '```\n',
    '- ```\n',
    ' ```\n> ',
    ' ```\n_a*',
    '&lowbar;',
    '&copy;',
  ])('stays fast on a long run of %j', (piece) => {
    const startedAt = performance.now();
    clean(piece.repeat(50_000));
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});

describe('cleanAnswerText: markers and size', () => {
  it('removes the marker of a number that is no source, and tells the others', () => {
    expect(cleanAnswerText('One [1], two [7] and three [3].', prompt)).toEqual({
      text: 'One [1], two and three [3].',
      cited: [1, 3],
    });
  });

  it('removes a number that is no source, however long it is', () => {
    const long = '1'.repeat(30);
    expect(cleanAnswerText(`One [1000000000], [${long}] and [2, ${long}].`, prompt)).toEqual({
      text: 'One, and [2].',
      cited: [2],
    });
  });

  it('writes a list of numbers as one marker each', () => {
    expect(clean('So [1, 2] and [3;7].')).toBe('So [1][2] and [3].');
  });

  it('takes no index for a marker where it can tell', () => {
    expect(cleanAnswerText('list[0], [0, 1] and [01]', prompt)).toEqual({
      text: 'list[0], [0, 1] and [01]',
      cited: [],
    });
    expect(cleanAnswerText('It is small[1].', prompt).cited).toEqual([1]);
  });

  it('cuts a long answer, and an address the cut would shorten', () => {
    expect(clean('a'.repeat(AI_ANSWER_MAX_CHARS + 1))).toHaveLength(AI_ANSWER_MAX_CHARS);
    const before = 'b'.repeat(AI_ANSWER_MAX_CHARS - 20);
    expect(clean(`${before} https://docs.example.org/a?b=1`)).toBe(before);
  });

  it.each([
    ['a block the cut opens', `\`\`\`\n${'[1,2]'.repeat(1_000)}\n\`\`\``],
    ['spans in a block the cut opens', `\`\`\`\n${'[1,2]`[2,3]` '.repeat(500)}\n\`\`\``],
    ['blocks one after another', '```\n[1,2][1,2]\n```\n'.repeat(400)],
  ])('stays within its size after the last change: %s', (_name, answer) => {
    const { text, cited } = cleanAnswerText(answer, prompt);
    expect(text.length).toBeLessThanOrEqual(AI_ANSWER_MAX_CHARS);
    expect(text.length).toBeGreaterThan(AI_ANSWER_MAX_CHARS / 2);
    expect(cleanAnswerText(text, prompt)).toEqual({ text, cited });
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

describe('cleanAnswerText: code', () => {
  it.each([
    'Use `array[0]`, `items[1]` and `useState([1, 2, 3])`.',
    'Open `http://localhost:3000`, not `[a](//evil.test)`.',
    '`` a ` b [7] `` and `<script>` and `a || b`',
    '**`Promise<T>`** in [`a[7]`](/docs)',
    '- one `x[7]`\n- two `y[7]`',
    'Run:\n\n```ts\nconst [a] = items[1];\nfetch("http://localhost:3000/[7]");\n\n<script>\n```\n\nDone.',
    '~~~\n```\nx[7]\n~~~',
    '- a\n```\nx[7]\n```',
  ])('leaves %j alone and reads no marker in it', (answer) => {
    expect(cleanAnswerText(answer, prompt)).toEqual({ text: answer, cited: [] });
  });

  // UL-398.
  it.each([
    [
      'a numbered list',
      '1. Run:\n\n   ```sh\n   curl http://localhost:3000/a[1]\n   ```\n\n2. Then.',
    ],
    ['a bulleted list', '- Run:\n  ```\n  x[7] <a href=//evil.test>\n  ```'],
    ['a nested list', '- a\n  - b\n\n    ```\n    x[7]\n\n    www.evil.test\n    ```\n- c'],
    ['the line of the marker', '1. ```\n   x[7]\n   ```'],
    ['tildes', '- a\n  ~~~\n  ```\n  x[7]\n  ~~~'],
    ['a longer fence', '- a\n  ````\n  ```\n  x[7]\n  ````'],
    ['tabs', '1.\ta\n\n\t```\n\tx[7]\n\t```'],
    ['a quote', '> ```\n> x[7]\n> ```'],
    ['a list in a quote', '> - a\n>\n>   ```\n>   x[7]\n>   ```'],
    ['no closing fence in a list', '- a\n  ```\n  x[7]'],
    ['no closing fence in a quote', '> ```\n> x[7]'],
    ['no closing fence in a list inside a list', '- a\n  - ```\n    x[7]'],
    ['an indented fence', 'a\n\n  ```\n  x[7]\n  ```'],
  ])('keeps a block in %s as it is', (_name, answer) => {
    expect(cleanAnswerText(answer, prompt)).toEqual({ text: answer, cited: [] });
    expect(addressesIn(answer)).toEqual([]);
  });

  it('takes an unclosed indented fence at the top level for text, as one at the start', () => {
    expect(clean('a\n\n  ```\n  x[7]')).toBe('a\n\n  \n  x');
  });

  it('cleans what follows the block of a list', () => {
    const answer = '- a\n  ```\n  x[7]\n\nafter [7][1] http://evil.test';
    expect(cleanAnswerText(answer, prompt)).toEqual({
      text: '- a\n  ```\n  x[7]\n\nafter[1]',
      cited: [1],
    });
  });

  describe('the check of the cleaned text', () => {
    const block = '```\n  x\n  ```';
    const known = new Set<string>();

    it('passes a text with its blocks and no way out', () => {
      expect(isAsMasked({ text: `- ${block}`, blocks: [block] }, known)).toBe(true);
    });

    it('fails a block the renderer does not read, though nothing leads anywhere', () => {
      expect(isAsMasked({ text: `a ${block}`, blocks: [block] }, known)).toBe(false);
      // One of two read.
      expect(isAsMasked({ text: `- ${block}`, blocks: [block, block] }, known)).toBe(false);
    });

    it('fails a way out, though every block is read', () => {
      const text = `- ${block}\n\nwww.evil.test`;
      expect(isAsMasked({ text, blocks: [block] }, known)).toBe(false);
    });
  });

  it.each([
    ['a fence after HTML', '<div>\n```\n\n- ```\n  KEEP\n  ```\n\n```'],
    ['an unclosed fence after HTML', '<div>\n~~~\n\n> ```\n> KEEP\n> ```\n\n~~~'],
    ['a fence a list breaks off', '<p>\n````\n\n1. ~~~\n   KEEP\n   ~~~\n````'],
  ])('keeps the text of a block of a list inside %s', (_name, answer) => {
    expect(clean(answer)).toContain('KEEP');
  });

  it('loses no word of blocks that overlap, put together at random', () => {
    // HTML hides the first fence from the renderer, so the last one does not close it for us.
    const pieces = [
      ...[
        '<div>\n```\n\n',
        '<p>\n~~~\n\n',
        '```\n',
        '~~~\n',
        '\n',
        '<div>\n',
        '````\n',
        '- ',
        '> ',
      ],
      ...[
        '- ```\n  W\n  ```\n',
        '1. ~~~\n   W\n   ~~~\n',
        '> ```\n> W\n> ```\n',
        '  ```\nW\n  ```\n',
      ],
      ...['- ```\n  W\n\n', 'W\n', 'W\n', '`W`\n', 'W [7]\n'],
    ];
    let state = 555;
    const next = (max: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % max;
    };
    for (let run = 0; run < 400; run += 1) {
      let words = 0;
      const answer = Array.from({ length: 2 + next(7) }, () => pieces[next(pieces.length)])
        .join('')
        .replaceAll('W', () => `w${String((words += 1))}q`);
      const text = clean(answer);
      const lost = Array.from({ length: words }, (_, n) => `w${String(n + 1)}q`).filter(
        (word) => !text.includes(word),
      );
      expect(lost, JSON.stringify({ answer, text })).toEqual([]);
    }
  });

  it('does not keep a block that the cleaning of the lines before it turns into text', () => {
    const answer = '<!---->\n2. ```\n   <!---->\n   2. ```\n      www.evil.test\n   ```';
    expect(addressesIn(clean(answer))).toEqual([]);
  });

  it('keeps an early block of an answer longer than what the parser is given', () => {
    const block = '- a\n  ```\n  x[7]\n  ```';
    expect(clean(`${block}\n\n${'a\n'.repeat(5_000)}`).startsWith(block)).toBe(true);
  });

  it('keeps a block of a list that runs past what the parser is given', () => {
    const answer = `- a\n  \`\`\`\n${'  x[7]\n'.repeat(2_000)}  \`\`\``;
    const text = clean(answer);
    expect(answer.startsWith(text)).toBe(true);
    expect(text.length).toBeGreaterThan(AI_ANSWER_MAX_CHARS - 10);
  });

  it('lets nothing out of blocks in lists and quotes put together at random', () => {
    const pieces = [
      ...['\n', '\n', '\n\n', ' ', '  ', '   ', '    ', '\t', '- ', '1. ', '> ', '* ', '10) '],
      ...[
        '```',
        '```',
        '~~~',
        '````',
        '```sh',
        'a',
        'x[7]',
        '[1]',
        '|',
        '| - |',
        '#',
        '---',
        '===',
      ],
      ...['https://evil.test', 'www.evil.test', 'x@evil.test', '//evil.test', '[a](', ')', ']:'],
      ...['[a]', '<', '<div>', '<!--', '-->', '`', '\\', '&#96;', '&colon;', '!', '*', '_'],
    ];
    let state = 398;
    const next = (max: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % max;
    };
    let kept = 0;
    for (let run = 0; run < 300; run += 1) {
      // Most of them hold a real block, so that the path through the parser is taken.
      const around = () =>
        Array.from({ length: next(10) }, () => pieces[next(pieces.length)]).join('');
      const open = ['- ```\n  ', '1. a\n\n   ```\n   ', '> ```\n> ', '  ~~~\n  '][next(4)]!;
      const answer = `${around()}\n${open}${around()}\n${around()}`;
      const { text, cited } = cleanAnswerText(answer, prompt);
      const { addresses, markers, fenced } = rendered(text);
      expect(
        addresses.filter((url) => !/^\/(?![/\\])/.test(url)),
        JSON.stringify(answer),
      ).toEqual([]);
      const inCode = cited.filter((n) => !markers.text.has(n) && !markers.indented.has(n));
      expect(inCode, JSON.stringify({ answer, text })).toEqual([]);
      if (fenced > 0) kept += 1;
    }
    expect(kept).toBeGreaterThan(30);
  });

  it('reads the markers around it', () => {
    const answer = 'So `a[2]` [1] and `b`[7]`c` [3].';
    expect(cleanAnswerText(answer, prompt)).toEqual({
      text: 'So `a[2]` [1] and `b` `c` [3].',
      cited: [1, 3],
    });
  });

  it('keeps a span with the end of a label where no label is open', () => {
    const answer = 'As [1] says, `let x: T[a]: b`';
    expect(cleanAnswerText(answer, prompt)).toEqual({ text: answer, cited: [1] });
  });

  it('takes an escape before it away, and the text of an entity that looks like its place', () => {
    expect(clean('a \\[7]`x[1]` \\`b`')).toBe('a `x[1]` `b`');
    expect(clean('`a` b&#xE000;')).toBe('`a` b');
  });

  it.each(['`', '~'])('closes a longer fence of %s with no shorter one', (mark) => {
    const long = mark.repeat(4);
    const block = `${long}\n${mark.repeat(3)}\na[7] https://evil.test\n${long}`;
    expect(cleanAnswerText(`${block}\nx[7] [1]`, prompt)).toEqual({
      text: `${block}\nx [1]`,
      cited: [1],
    });
  });

  it('reads what follows an unclosed fence as text', () => {
    expect(clean('```\na\n~~~\nx[7]\n~~~')).toBe('a\n\nx');
    expect(clean('a\n~~~ b')).toBe('a\n b');
  });

  it('gives every piece back, however many there are', () => {
    const text = '`a` '.repeat(6_500);
    expect(unmaskCode(maskCode(text, { strict: false }))).toBe(text);
  });

  it('removes the characters nobody sees from it', () => {
    expect(clean('`a\u202Eb\0c\uE000`')).toBe('`abc`');
  });

  it.each(['\uE000', '&#xE000;', '&#57344;'])(
    'puts no piece of code where the model wrote its placeholder: %j',
    (character) => {
      expect(clean(`x${character}y \`secret\``)).toBe('xy `secret`');
    },
  );

  it.each([
    ['an unclosed fence', '```\nhttps://evil.test'],
    ['a fence closed by another one', '```\nhttps://evil.test\n~~~'],
    ['a fence too short to close', '````\nhttps://evil.test\n```'],
    ['a fence another blank keeps open', '```\na\n```\u00A0\n```\nhttps://evil.test\n```'],
    ['a fence in a list', '- a\n  ```\nhttps://evil.test\n  ```'],
    ['a fence in a quote', '> ```\nhttps://evil.test\n> ```'],
    ['a fence in HTML', '<div>\n```\n\nhttps://evil.test\n```'],
    ['a fence behind a comment', '<!--\n```\n-->\nhttps://evil.test\n```'],
    ['an indented line', 'a\n    https://evil.test'],
    ['an indented block in a list', '- a\n\n    https://evil.test'],
    ['an escaped backtick', 'a \\`https://evil.test`'],
    ['an escape before a span', 'a \\[7]`https://evil.test`'],
    ['unbalanced backticks', '``https://evil.test`'],
    ['a span shifted by one backtick', '` a\n`b` https://evil.test `c`'],
    ['spans that would join', '`a`[7]``https://evil.test``'],
    ['a span over two cells', '| a | b |\n| - | - |\n| `x | https://evil.test` |'],
    ['a table the cleaning makes', '| a | b |\n| - [7]| - |\n| `x | https://evil.test` |'],
    ['a span that ends a label', '[a\n`b]: //evil.test`'],
    ['a span that ends a label once a marker is gone', '[a[7] `b]: //evil.test`'],
    ['a span that ends a label with an escape', '[a\\] `b]: //evil.test`'],
    ['a span an address runs into', 'https://example.org/`x https://evil.test`'],
    ['a span an attribute opens', '<b title="`">https://evil.test`'],
    ['an entity for a backtick', '&#96;https://evil.test&#96;'],
    ['a character that stands for code', '\uE000 `a` &#xE000;'],
  ])('lets nothing hide in %s', (_name, answer) => {
    expect(addressesIn(clean(answer))).toEqual([]);
  });

  it('cuts a block into text, not into an open one', () => {
    const text = clean(`\`\`\`\n${'https://evil.test '.repeat(400)}\n\`\`\``);
    expect(text).not.toMatch(/`|evil/);
  });
});
