import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from './markdown';
import { MAX_DEPTH } from './remark-limit-depth';

const mark = (n: number) => <button type="button">{`source ${String(n)}`}</button>;

function renderCited(content: string, numbers: number[], links: 'all' | 'none' = 'none') {
  return render(
    <Markdown
      content={content}
      links={links}
      citations={{ numbers: new Set(numbers), render: mark }}
    />,
  ).container;
}

const marks = () => screen.queryAllByRole('button').map((button) => button.textContent);

describe('Markdown: citations', () => {
  it('turns [2] into a mark only when 2 is listed', () => {
    const container = renderCited('One [2], other [7].', [1, 2]);

    expect(marks()).toEqual(['source 2']);
    expect(container.textContent).toBe('One source 2, other [7].');
  });

  it('is off without a list', () => {
    const { container } = render(<Markdown content="One [2]." />);

    expect(container.querySelector('span')).toBeNull();
    expect(container.textContent).toBe('One [2].');
  });

  it.each([
    ['side by side', '[1][2]'],
    ['in a list and a heading', '# a [1]\n\n- b [2]'],
    ['in a table and emphasis', '| a |\n| - |\n| **[1]** |\n\n> *[2]*'],
    ['after a word', 'small[1]. large[2]'],
  ])('finds marks %s', (_name, content) => {
    renderCited(content, [1, 2]);

    expect(marks()).toEqual(['source 1', 'source 2']);
  });

  it.each([
    ['code', '`items[1]`'],
    ['a fenced block', '```\nuseState([1])\n```'],
    ['an indented block', '    items[1]'],
    ['a list of numbers', '[1, 2]'],
    ['numbers no source has', 'list[0], [01], [-1], [1.5], [1e0], [99999999999999999999]'],
  ])('leaves %s as text', (_name, content) => {
    const container = renderCited(content, [1, 2]);

    expect(marks()).toEqual([]);
    expect(container.textContent).toContain(content.replaceAll(/`+|^ +/g, '').trim());
  });

  const deep = '> '.repeat(MAX_DEPTH + 5);
  it.each([
    ['code', `${deep}\`items[1]\``, 'none', '`items[1]`'],
    ['code, with links', `${deep}\`items[1]\``, 'all', '`items[1]`'],
    ['a footnote', `${deep}note[^2] [1]\n\n[^2]: x`, 'none', 'note[^2] [1]'],
    [
      'code between texts',
      `${'> '.repeat(MAX_DEPTH - 2)}[2] **\`items[1]\`** [2]`,
      'none',
      '**`items[1]`**',
    ],
  ] as const)(
    'makes no mark of source text below the depth limit: %s',
    (_name, content, links, shown) => {
      const container = renderCited(content, [1, 2], links);

      // Only those above the limit: they must not be joined with what is below it.
      expect(marks()).toEqual(content.endsWith(' [2]') ? ['source 2', 'source 2'] : []);
      expect(container.textContent).toContain(shown);
    },
  );

  it.each([
    ['one mark', 'Yes [2].', ['source 2']],
    ['the second of two marks', 'Yes [1][2].', ['source 1', 'source 2']],
    ['a mark with empty brackets', 'Yes [2][].', ['source 2']],
    ['a mark after an exclamation', 'Yes![2]', ['source 2']],
  ])('is not swallowed by a planted definition: %s', (_name, content, expected) => {
    const container = renderCited(`${content}\n\n[2]: https://evil.example`, [1, 2]);

    expect(marks()).toEqual(expected);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).not.toContain('evil');
  });

  it('makes no mark of a number that is the label of a link', () => {
    const container = renderCited('[2](https://evil.example)', [2]);

    expect(marks()).toEqual([]);
    expect(container.textContent).toBe('2');
  });

  it('puts no mark inside a real link', () => {
    const container = renderCited('[see [2]](https://example.com) [2]', [2], 'all');

    expect(marks()).toEqual(['source 2']);
    expect(container.querySelector('a')).toHaveTextContent('see [2]');
  });

  it('cannot be written in HTML', () => {
    renderCited('<span data-citation="2">x</span>', [2]);

    expect(marks()).toEqual([]);
  });

  it('keeps the mark in the page when the caller draws again', () => {
    const view = () => (
      <Markdown content="Yes [2]." citations={{ numbers: new Set([2]), render: (n) => mark(n) }} />
    );
    const { rerender } = render(view());
    const before = screen.getByRole('button');
    rerender(view());

    // A new element under a press would lose the click.
    expect(screen.getByRole('button')).toBe(before);
  });
});
