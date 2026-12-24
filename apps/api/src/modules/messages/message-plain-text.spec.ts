import { describe, expect, it } from 'vitest';
import { messagePlainText } from './message-plain-text.js';

describe('messagePlainText', () => {
  it.each([
    ['plain text stays as is', 'deploy at noon', 'deploy at noon'],
    [
      'bold and italic lose their markers',
      '**жирного** и _курсив_ ~~old~~',
      'жирного и курсив old',
    ],
    [
      'a link keeps its label, not its address',
      'see [the docs](https://secret.example.com/x)',
      'see the docs',
    ],
    ['a bare URL is its own label', 'https://example.com/a', 'https://example.com/a'],
    [
      'inline code keeps its code',
      'call `useConnectionStore()` now',
      'call useConnectionStore() now',
    ],
    ['a code block keeps its code, not the fence', '```ts\nconst a = 1;\n```', 'const a = 1;'],
    ['an image keeps its alt text', '![build log](https://x.y/a.png)', 'build log'],
    ['raw HTML is dropped like the renderer drops it', 'hi <b>there</b>', 'hi there'],
    ['a mention stays as typed', 'ping @ann please', 'ping @ann please'],
    ['a heading loses its hashes', '# Release', 'Release'],
  ])('%s', (_, body, text) => {
    expect(messagePlainText(body)).toBe(text);
  });

  it('puts blocks on separate lines', () => {
    expect(messagePlainText('first\n\n- one\n- two\n\n> quoted\n\n---\n\nlast')).toBe(
      'first\none\ntwo\nquoted\nlast',
    );
  });

  it('separates table cells and rows', () => {
    expect(messagePlainText('| a | b |\n| - | - |\n| c | d |')).toBe('a b\nc d');
  });

  it('keeps a soft line break and turns a hard one into a newline', () => {
    expect(messagePlainText('one\ntwo')).toBe('one\ntwo');
    expect(messagePlainText('one  \ntwo')).toBe('one\ntwo');
  });

  it('drops link definitions and footnote markers but keeps footnote text', () => {
    expect(
      messagePlainText('[a][ref] text[^1]\n\n[ref]: https://hidden.example\n\n[^1]: note'),
    ).toBe('a text\nnote');
  });

  it.each([
    ['snake_case keeps its underscores', 'rename my_old_name', 'rename my_old_name'],
    ['__dunder__ is bold, as rendered', '__init__ runs', 'init runs'],
    ['an escape loses its backslash', 'not \\*bold\\*', 'not bold'],
    ['a link title goes with the address', '[docs](https://x.y "Title")', 'docs'],
    ['an autolink shows its URL', '<https://x.y/z>', 'https://x.y/z'],
    ['a task box goes', '- [x] done', 'done'],
    ['an HTML comment goes', 'a <!-- hidden --> b', 'a b'],
    ['a setext underline goes', 'Title\n=====', 'Title'],
    ['a code block in a quote keeps its code', '> ```\n> a **b**\n> ```', 'a **b**'],
    ['an unclosed fence keeps the rest as code', '```\nx = *y*', 'x = *y*'],
    [
      'inline code keeps angle brackets, brackets and stars',
      '`Array<string>` and `<Button>` in `handlers[name](event)` for `*.ts`',
      'Array<string> and <Button> in handlers[name](event) for *.ts',
    ],
    ['a double-backtick span keeps a backtick inside', '``a ` b`` c', 'a ` b c'],
    ['an unpaired backtick is literal markup and goes', 'a ` *b*', 'a b'],
    ['markup around code spans still goes', '**bold** `x*y` _it_', 'bold x*y it'],
    [
      'a line that only starts like a link definition is a paragraph',
      '[TODO]: проверить деплой',
      '[TODO]: проверить деплой',
    ],
    ['a link definition with a title goes', '[ref]: https://h.example "Title"', ''],
    ['a table delimiter row goes', '| a | b |\n| --- | :-: |\n| 1 | 2 |', 'a b\n1 2'],
  ])('%s', (_, body, text) => {
    expect(messagePlainText(body)).toBe(text);
  });

  it.each([
    ['deep quotes', `${'>'.repeat(4000)} deep`],
    ['deep lists', `${'- '.repeat(2000)}x`],
    ['ordered lists', `${' 1. '.repeat(1000)}x`],
    ['unclosed links', '[a](b'.repeat(800)],
    ['brackets', '['.repeat(4000)],
    ['tags', '<a '.repeat(1333)],
    ['comments', '<!--'.repeat(1000)],
    ['underscores', '_a'.repeat(2000)],
    ['rules', `${'- '.repeat(1999)}x`],
    ['table rows', `${'|-'.repeat(1999)}x`],
    ['a delimiter row of spaces around a dash', `${' '.repeat(1333)}-${' '.repeat(2665)}x`],
    ['a delimiter row of tabs and pipes', `${'\t|'.repeat(1000)}-${' |'.repeat(999)}x`],
    [
      'backtick runs of growing length',
      Array.from({ length: 88 }, (_, n) => '`'.repeat(n + 1)).join('a'),
    ],
    ['unpaired backticks', '`a'.repeat(2000)],
  ])('stays fast on crafted input: %s', (_, body) => {
    const started = performance.now();
    messagePlainText(body);
    // A real quadratic blowup takes seconds; 1000 ms leaves headroom for loaded CI runners.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  describe('mention tokens (UL-234, UL-235)', () => {
    const id = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f42';

    it.each([
      ['a user mention loses its id', `ping <@${id}> please`, 'ping @ please'],
      ['in any letter case', `ping <@${id.toUpperCase()}>`, 'ping @'],
      ['@here keeps its word', '<!here> standup in 5', '@here standup in 5'],
      [
        'several in one line, next to markup',
        `**<@${id}>** and <@${id}>, <!here>`,
        '@ and @, @here',
      ],
      ['inside code they stay as written', `\`<@${id}>\` and \`<!here>\``, `<@${id}> and <!here>`],
      ['a malformed token is plain text', '<@not-a-uuid> <!there>', '<@not-a-uuid> <!there>'],
    ])('%s', (_, body, text) => {
      expect(messagePlainText(body)).toBe(text);
    });

    it('leaves no part of the id to index', () => {
      expect(messagePlainText(`<@${id}>`)).not.toMatch(/0193a6f2|3e5c8b1d0f42/);
    });
  });

  describe('names of mentioned people (UL-846)', () => {
    const ann = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f42';
    const other = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f43';
    const named = (body: string, names: Record<string, string> = { [ann]: 'Ann' }) =>
      messagePlainText(body, { mentionName: (id) => names[id] });

    it('names a mention outside code, in any letter case', () => {
      expect(named(`**<@${ann}>**, _<@${ann.toUpperCase()}>_ and <!here>`)).toBe(
        '@Ann, @Ann and @here',
      );
    });

    it('keeps the token inside a code span and a fenced block', () => {
      expect(named(`\`<@${ann}>\` <@${ann}>\n\`\`\`\n<@${ann}>\n\`\`\``)).toBe(
        `<@${ann}> @Ann\n<@${ann}>`,
      );
    });

    it.each(['*Ann*', '<b>Ann</b>', '[x](https://y.z)', '__a__ `b` \\*', '$& $1', 'a  |  b\tc'])(
      'puts the name %j in literally',
      (name) => {
        expect(named(`hi <@${ann}>!`, { [ann]: name })).toBe(`hi @${name}!`);
      },
    );

    it('leaves a person it cannot name as a bare @', () => {
      expect(named(`<@${ann}> <@${other}>`)).toBe('@Ann @');
    });

    it('keeps the private-use characters of the body, and none of them points at a name', () => {
      expect(named(`\uE000 <@${ann}> \`\uE001\`\n\`\`\`\n\uE002\n\`\`\``)).toBe(
        '\uE000 @Ann \uE001\n\uE002',
      );
    });

    it('keeps a link whose label is at the length limit a link', () => {
      const label = 'x'.repeat(499);
      expect(named(`[<@${ann}>${label}](https://y.z)`)).toBe(`@Ann${label}`);
    });

    it('gives each mention its own name when one of them is dropped with a link address', () => {
      expect(named(`[a](<@${ann}>) <@${other}>`, { [ann]: 'Ann', [other]: 'Bob' })).toBe('a @Bob');
    });

    it('changes nothing in a text without the option', () => {
      expect(messagePlainText(`\uE0000\uE001 <@${ann}>`)).toBe('\uE0000\uE001 @');
    });
  });

  it('is empty for a body of markup only', () => {
    expect(messagePlainText('<div></div>')).toBe('');
    expect(messagePlainText('***')).toBe('');
  });
});
