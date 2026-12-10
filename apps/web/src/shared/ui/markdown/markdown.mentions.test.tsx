import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { Markdown, type MentionResolver } from './markdown';

const ADA = '019a8f00-0000-7000-8000-00000000000a';
const ME = '019a8f00-0000-7000-8000-00000000000c';
const GONE = '019a8f00-0000-7000-8000-00000000000f';

const mentions: MentionResolver = {
  nameOf: (userId) => ({ [ADA]: 'Ада', [ME]: 'Алекс' })[userId],
  isSelf: (userId) => userId === ME,
};

function renderRu(content: string, resolver: MentionResolver | undefined = mentions) {
  return renderWithIntl(<Markdown content={content} mentions={resolver} softBreaks />, {
    locale: 'ru',
  });
}

const mentionNodes = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-mention]')].map((node) => ({
    kind: node.getAttribute('data-mention'),
    self: node.hasAttribute('data-self'),
    text: node.textContent,
  }));

describe('Markdown mentions (UL-253)', () => {
  it('shows <@userId> as @Name and <!here> as @here', () => {
    const { container } = renderRu(`Привет, <@${ADA}> и <!here>!`);

    expect(container.textContent).toBe('Привет, @Ада и @here!');
    expect(mentionNodes(container)).toEqual([
      { kind: 'user', self: false, text: '@Ада' },
      { kind: 'here', self: false, text: '@here' },
    ]);
  });

  it('marks a mention of the reader, in any letter case of the id', () => {
    const { container } = renderRu(`<@${ME.toUpperCase()}>, глянь`);

    expect(mentionNodes(container)).toEqual([{ kind: 'user', self: true, text: '@Алекс' }]);
  });

  it('shows a placeholder, not the raw id, for someone the page does not know', () => {
    const { container } = renderRu(`<@${GONE}> писал`);

    expect(container.textContent).toBe('@неизвестный писал');
    expect(container.textContent).not.toContain(GONE);
  });

  it('keeps mentions inside code as typed', () => {
    const { container } = renderRu(`\`<@${ADA}>\` и\n\n\`\`\`\n<!here>\n\`\`\``);

    expect(mentionNodes(container)).toEqual([]);
    expect(screen.getByText(`<@${ADA}>`)).toBeInTheDocument();
    expect(container.querySelector('pre')?.textContent).toContain('<!here>');
  });

  it('works inside formatting and lists', () => {
    const { container } = renderRu(`- **<@${ADA}>** готово`);

    expect(container.querySelector('li strong [data-mention]')?.textContent).toBe('@Ада');
  });

  it('lets no other span or attribute through the sanitizer', () => {
    const { container } = renderRu('<span data-mention="user" data-user-id="x">fake</span>');

    expect(mentionNodes(container)).toEqual([]);
  });
});
