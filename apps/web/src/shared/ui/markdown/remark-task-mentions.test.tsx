import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown, type TaskMentions } from './markdown';

const taskMentions: TaskMentions = {
  projectKey: 'WEB',
  taskHref: (taskKey) => `/workspaces/acme/projects/WEB/tasks/${taskKey}`,
};

function renderMentions(content: string, mentions: TaskMentions = taskMentions): HTMLElement {
  return render(<Markdown content={content} softBreaks taskMentions={mentions} />).container;
}

function mentionKeys(container: HTMLElement): string[] {
  return [...container.querySelectorAll('a[data-task-key]')].map(
    (link) => link.getAttribute('data-task-key') ?? '',
  );
}

describe('Markdown: task mentions', () => {
  it('links a key of the channel project to the task card, in the same tab', () => {
    renderMentions('Глянь WEB-123, пожалуйста');

    const link = screen.getByRole('link', { name: 'WEB-123' });
    expect(link).toHaveAttribute('href', '/workspaces/acme/projects/WEB/tasks/WEB-123');
    expect(link).toHaveAttribute('data-task-key', 'WEB-123');
    expect(link).not.toHaveAttribute('target');
    expect(link.closest('p')?.textContent).toBe('Глянь WEB-123, пожалуйста');
  });

  it.each([
    ['start and end of the text', 'WEB-1', ['WEB-1']],
    ['several keys', 'WEB-1, WEB-2 и (WEB-30).', ['WEB-1', 'WEB-2', 'WEB-30']],
    ['after punctuation and quotes', '«WEB-7»: см. WEB-8!', ['WEB-7', 'WEB-8']],
    ['inside emphasis and strong', '*WEB-4* и **WEB-5**', ['WEB-4', 'WEB-5']],
    [
      'list item, quote and table cell',
      '- WEB-1\n\n> WEB-2\n\n| a |\n| - |\n| WEB-3 |',
      ['WEB-1', 'WEB-2', 'WEB-3'],
    ],
    ['heading', '# WEB-9 готова', ['WEB-9']],
    ['across a soft line break', 'WEB-1\nWEB-2', ['WEB-1', 'WEB-2']],
    ['footnote text', 'см.[^1]\n\n[^1]: WEB-11', ['WEB-11']],
  ])('finds keys: %s', (_name, content, keys) => {
    expect(mentionKeys(renderMentions(content))).toEqual(keys);
  });

  it.each([
    ['inline code', 'запусти `WEB-1`'],
    ['code block', '```\nfix WEB-1\n```'],
    ['indented code', '    WEB-1'],
    ['label of a link', '[WEB-1](https://example.com)'],
    ['label of a reference link', '[WEB-1][ref]\n\n[ref]: https://example.com'],
    ['url of an autolink', 'https://example.com/WEB-1'],
    ['angle autolink', '<https://example.com/issues/WEB-1>'],
    ['email', 'WEB-1@example.com'],
  ])('leaves alone: %s', (_name, content) => {
    expect(mentionKeys(renderMentions(content))).toEqual([]);
  });

  it.each([
    ['another project', 'API-12'],
    ['longer prefix ending in the key', 'XWEB-12'],
    ['prefix joined by a dash', 'A-WEB-12'],
    ['lower case', 'web-12'],
    ['number with a leading zero', 'WEB-012'],
    ['zero', 'WEB-0'],
    ['letters right after', 'WEB-12a'],
    ['a second dash', 'WEB-1-2'],
    ['underscore', 'WEB-1_x'],
    ['cyrillic right after', 'WEB-1й'],
    ['no number', 'WEB-'],
  ])('keeps as text: %s', (_name, content) => {
    const container = renderMentions(content);

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe(content);
  });

  it('does nothing without a project key', () => {
    const container = render(<Markdown content="WEB-1" />).container;

    expect(container.querySelector('a')).toBeNull();
  });

  it('does nothing for a key that is not a project key (no regex injection)', () => {
    const container = renderMentions('WEB-1 и .*-1', { ...taskMentions, projectKey: '.*' });

    expect(container.querySelector('a')).toBeNull();
  });

  it('draws a mention with the given renderer (extension point for UL-291)', () => {
    renderMentions('WEB-5', {
      ...taskMentions,
      render: ({ taskKey, href, children }) => (
        <a href={href} data-testid="custom">
          {children} · {taskKey}
        </a>
      ),
    });

    expect(screen.getByTestId('custom')).toHaveTextContent('WEB-5 · WEB-5');
    expect(screen.getByTestId('custom')).toHaveAttribute(
      'href',
      '/workspaces/acme/projects/WEB/tasks/WEB-5',
    );
  });
});

describe('Markdown: task mentions and the sanitizer', () => {
  it.each([
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html,<script>alert(1)</script>'],
  ])('drops an unsafe card address from the link: %s', (_name, href) => {
    const container = renderMentions('WEB-1', { ...taskMentions, taskHref: () => href });

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('WEB-1');
  });

  it.each([
    ['protocol-relative', '//evil.example/x'],
    ['another site', 'https://evil.example/x'],
  ])('does not treat an address off this site as a mention: %s', (_name, href) => {
    const container = renderMentions('WEB-1', { ...taskMentions, taskHref: () => href });

    const link = container.querySelector('a');
    // It falls back to the ordinary external link: new tab, no opener.
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('percent-encodes a backslash, so the address stays on this site', () => {
    const container = renderMentions('WEB-1', {
      ...taskMentions,
      taskHref: () => '/\\evil.example/x',
    });

    expect(container.querySelector('a')).toHaveAttribute('href', '/%5Cevil.example/x');
  });

  it('keeps the key text escaped in the address', () => {
    const container = renderMentions('WEB-1', {
      ...taskMentions,
      taskHref: (taskKey) => `/tasks/${taskKey}"><script>alert(1)</script>`,
    });

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(1);
  });

  it('cannot be forged with raw html', () => {
    const container = renderMentions('<a data-task-key="WEB-1" href="/evil">x</a>');

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('x');
  });

  it('links only the text of a raw html anchor, to the real card', () => {
    const container = renderMentions(
      '<a data-task-key="WEB-2" href="javascript:alert(1)">WEB-1</a>',
    );

    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(mentionKeys(container)).toEqual(['WEB-1']);
    expect(container.querySelector('a')).toHaveAttribute(
      'href',
      '/workspaces/acme/projects/WEB/tasks/WEB-1',
    );
  });

  it('turns a markdown link with a path into an external link, not a mention', () => {
    const container = renderMentions('[WEB-1](/workspaces/acme/projects/WEB/tasks/WEB-1)');

    expect(mentionKeys(container)).toEqual([]);
    expect(screen.getByRole('link')).toHaveAttribute('target', '_blank');
  });

  it('lets no other data attribute through', () => {
    const container = renderMentions('WEB-1 и [x](https://example.com)');

    const attributes = [...container.querySelectorAll('*')].flatMap((element) =>
      element.getAttributeNames(),
    );
    expect(attributes.filter((name) => name.startsWith('data-') && name !== 'data-slot')).toEqual([
      'data-task-key',
    ]);
  });
});
