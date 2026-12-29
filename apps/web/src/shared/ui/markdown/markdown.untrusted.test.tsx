import { cleanup, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from './markdown';
import { MAX_DEPTH } from './remark-limit-depth';

const EVIL = 'https://evil.example/?q=secret';

const TAGS = new Set(
  'a blockquote br code del div em h1 h2 h3 h4 h5 h6 hr input li ol p pre section span strong sup table tbody td th thead tr ul'.split(
    ' ',
  ),
);
const ATTRIBUTES = new Set(
  'class id data-slot data-footnotes type checked disabled readonly'.split(' '),
);

/**
 * Everything in the DOM that is not known to be harmless: an allow-list, so that an attribute
 * nobody thought of is found as well. A link may only lead to an element of the same text.
 */
function leaks(container: HTMLElement): string[] {
  const found: string[] = [];
  for (const element of container.querySelectorAll('*')) {
    const tag = element.localName;
    if (!TAGS.has(tag)) found.push(tag);
    for (const { name, value } of element.attributes) {
      const harmless =
        ATTRIBUTES.has(name) ||
        name.startsWith('aria-') ||
        (name === 'start' && tag === 'ol') ||
        // The alignment of a table column, one of three words.
        (name === 'style' &&
          /^t[dh]$/.test(tag) &&
          /^text-align: (left|center|right);$/.test(value)) ||
        (name === 'href' &&
          value.startsWith('#') &&
          container.contains(document.getElementById(value.slice(1))));
      if (!harmless) found.push(`${tag}[${name}=${value}]`);
    }
  }
  return found;
}

function renderUntrusted(content: string): HTMLElement {
  return render(<Markdown content={content} links="none" />).container;
}

/** Hostile input, and what the reader must still see of it. */
const hostile: [name: string, content: string, shown: string][] = [
  ['inline link', `[details](${EVIL})`, 'details'],
  ['inline link with a title', `[details](${EVIL} "secret title")`, 'details'],
  ['link with markup in the label', `[a **b** \`c\`](${EVIL})`, 'a b c'],
  ['link without a label', `[](${EVIL})`, EVIL],
  ['link with a blank label', `[ ](${EVIL})`, EVIL],
  ['link in every kind of block', `# [a](${EVIL})\n> [b](${EVIL})\n- [c](${EVIL})`, 'a'],
  ['link in a table', `| a |\n| ---: |\n| [cell](${EVIL}) |`, 'cell'],
  ['full reference', `[details][ref]\n\n[ref]: ${EVIL}`, '[details][ref]'],
  ['collapsed reference', `[details][]\n\n[details]: ${EVIL}`, '[details]'],
  ['shortcut reference', `[details]\n\n[details]: ${EVIL} "t"`, '[details]'],
  ['definition in a quote', `[details]\n\n> [details]: ${EVIL}`, '[details]'],
  ['autolink', `<${EVIL}>`, EVIL],
  ['bare URL', `see ${EVIL}`, EVIL],
  ['bare www', 'see www.evil.example/secret', 'www.evil.example/secret'],
  ['bare email', 'write to secret@evil.example', 'secret@evil.example'],
  ['email autolink', '<secret@evil.example>', 'secret@evil.example'],
  ['mailto', '[write](mailto:a@evil.example?body=secret)', 'write'],
  ['image', `![chart](${EVIL} "t")`, 'chart'],
  ['image without a text', `![](${EVIL})`, EVIL],
  ['reference image', `![chart][ref]\n\n[ref]: ${EVIL}`, '![chart][ref]'],
  ['image in a link', `[![badge](${EVIL})](${EVIL})`, 'badge'],
  ['image without a text in a link', `[![](${EVIL})](${EVIL})`, EVIL],
  ['image deep in a link', `[**![badge](${EVIL})**](${EVIL})`, 'badge'],
  ['HTML link', `<a href="${EVIL}" ping="${EVIL}">text</a>`, 'text'],
  ['HTML image', `x <img src="${EVIL}" srcset="${EVIL} 2x" onerror="alert(1)">`, 'x'],
  ['HTML frame', `x\n\n<iframe src="${EVIL}"></iframe>`, 'x'],
  ['HTML style', `x <style>body{background:url(${EVIL})}</style>`, 'x'],
  ['HTML style attribute', `<b style="background:url(${EVIL})">text</b>`, 'text'],
  ['HTML svg', `x <svg><image href="${EVIL}" /><a xlink:href="${EVIL}">y</a></svg>`, 'x'],
  ['HTML form', `x <form action="${EVIL}"><button formaction="${EVIL}">go</button></form>`, 'x'],
  ['Markdown inside HTML', `<div>\n\n[details](${EVIL})\n\n</div>`, 'details'],
  ['entities in the address', '[x](https&colon;&sol;&#x2f;evil.example)', 'x'],
  ['javascript', '[x](javascript:alert(1))', 'x'],
  ['javascript by entities', '[x](java&#115;cript&colon;alert(1))', 'x'],
  ['data', '![x](data:image/svg+xml;base64,PHN2Zz4=)', 'x'],
  ['protocol-relative', '[x](//evil.example/secret)', 'x'],
  ['backslash', '[x](/\\\\evil.example)', 'x'],
  ['tab in the address', '[x](</\t/evil.example>)', 'x'],
  ['line break in the address', '[x](/&#10;/evil.example)', 'x'],
  ['control characters', '[x](&#1;https://evil.example)', 'x'],
  ['path in the app', '[x](/workspaces/team/channels/1)', 'x'],
  ['relative address', '[x](settings?delete=1)', 'x'],
  ['address in the page', '[x](#footnote)', 'x'],
  ['empty address', '[x]()', 'x'],
  ['deeper than the limit', `${'> '.repeat(MAX_DEPTH + 5)}[x](${EVIL})`, 'x'],
  ['deep emphasis', `${'*a **b '.repeat(20)}[x](${EVIL})${'** *'.repeat(20)}`, 'x'],
  [
    'deep lists',
    Array.from({ length: 30 }, (_, n) => `${'  '.repeat(n)}- [x](${EVIL})`).join('\n'),
    'x',
  ],
  ['link and image in a footnote', `a[^1]\n\n[^1]: [x](${EVIL}) ![y](${EVIL})`, 'x'],
  ['address as the name of a footnote', `a[^${EVIL}]\n\n[^${EVIL}]: text`, 'text'],
  ['mentions and a task key', '<@019a8f00-0000-7000-8000-000000000001> <!here> WEB-12', 'WEB-12'],
];

describe('Markdown with links="none"', () => {
  it.each(hostile)('leads nowhere: %s', (_name, content, shown) => {
    const container = renderUntrusted(content);

    expect(leaks(container)).toEqual([]);
    expect(container.textContent).toContain(shown);
  });

  // The assertion above is only worth something if it sees what the default lets through.
  it.each([
    ['link', `[x](${EVIL})`],
    ['image', `![x](${EVIL})`],
    ['bare URL', EVIL],
    ['path', '[x](/workspaces)'],
    ['address in the page', '[x](#nowhere)'],
  ])('is not the default: %s', (_name, content) => {
    expect(leaks(render(<Markdown content={content} />).container)).not.toEqual([]);
  });

  it('keeps a footnote that jumps inside the text', () => {
    const container = renderUntrusted('Text[^1].\n\n[^1]: Note.');

    const [there, back] = container.querySelectorAll('a');
    expect(document.getElementById(there?.hash.slice(1) ?? '')).toHaveTextContent('Note.');
    expect(document.getElementById(back?.hash.slice(1) ?? '')).toBe(there);
  });

  it('keeps the rest of the formatting', () => {
    const container = renderUntrusted('**bold** `code` ~~old~~\n\n- item\n\n| a |\n| - |\n| b |');

    for (const tag of ['strong', 'code', 'del', 'li', 'td']) {
      expect(container.querySelector(tag)).not.toBeNull();
    }
  });

  it('makes no link of a task key, whatever the caller asks for', () => {
    const { container } = render(
      <Markdown
        content="WEB-12"
        links="none"
        taskMentions={{ projectKey: 'WEB', taskHref: (key) => `/tasks/${key}` }}
      />,
    );

    expect(leaks(container)).toEqual([]);
    expect(container).toHaveTextContent('WEB-12');
  });

  it('leads nowhere in any mix of hostile pieces', { timeout: 30_000 }, () => {
    const pieces = [
      ...hostile.filter(([, content]) => content.length < 100).map(([, content]) => content),
      ...'[ ] ( ) ! < > * ** _ ` ``` ~~ | \\ & # : " \' ^ [^1] [1] [2] ]( ][ ]: [^1]: [2]:'.split(
        ' ',
      ),
      ...['\n', '\n\n', '\n> ', '\n- ', '\n    ', '\n| - |\n', ' ', '\t', '\u0000', '\u200B', EVIL],
    ];
    // A fixed seed (mulberry32): a failure is the same on every run.
    let seed = 403;
    const random = (below: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };

    for (let round = 0; round < 250; round += 1) {
      const content = Array.from(
        { length: 2 + random(14) },
        () => pieces[random(pieces.length)] ?? '',
      ).join('');
      expect(leaks(renderUntrusted(content)), JSON.stringify(content)).toEqual([]);
      cleanup();
    }
  });
});
