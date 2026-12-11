import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { Markdown } from './markdown';
import { MentionsProvider, type MentionDirectory } from './mention';

const ANN = '0190a6f2-7c4e-7a10-8b2a-0123456789ab';
const ME = '0190a6f2-7c4e-7a10-8b2a-ba9876543210';
const GONE = '0190a6f2-7c4e-7a10-8b2a-aaaaaaaaaaaa';

const names = new Map([
  [ANN, 'Ann Lee'],
  [ME, 'Me Myself'],
]);
const directory: MentionDirectory = { currentUserId: ME, nameOf: (id) => names.get(id) };

function renderBody(content: string, mentions = true) {
  return renderWithIntl(
    <MentionsProvider value={directory}>
      <Markdown content={content} softBreaks mentions={mentions} />
    </MentionsProvider>,
  );
}

describe('Markdown mentions (UL-253)', () => {
  it('shows <@userId> as @Name and highlights the reader more strongly', () => {
    const { container } = renderBody(`hi <@${ANN}> and <@${ME.toUpperCase()}>!`);

    const [ann, me] = container.querySelectorAll('[data-mention="user"]');
    expect(ann?.textContent).toBe('@Ann Lee');
    expect(ann).not.toHaveAttribute('data-mention-self');
    expect(me?.textContent).toBe('@Me Myself');
    expect(me).toHaveAttribute('data-mention-self', 'true');
    expect(container.textContent).toBe('hi @Ann Lee and @Me Myself!');
  });

  it('shows a user the client does not know as a placeholder, not the raw token', () => {
    const { container } = renderBody(`ping <@${GONE}>`);
    expect(container.textContent).toBe('ping @unknown user');
    expect(container.textContent).not.toContain('<@');
  });

  it('shows <!here> as @here, also at the start of a line with Markdown after it', () => {
    const { container } = renderBody('<!here> look at **this**\nand <!here> again');

    const here = container.querySelectorAll('[data-mention="here"]');
    expect(here).toHaveLength(2);
    expect(here[0]?.textContent).toBe('@here');
    expect(here[0]).toHaveAttribute('data-mention-self', 'true');
    expect(container.querySelector('strong')?.textContent).toBe('this');
    expect(container.textContent).not.toContain('<!here>');
  });

  it('does not turn look-alike text into @here', () => {
    const { container } = renderBody(
      'a <@here> b \\<!here> c \uE000here\uE000 `<@here>` [x](<!here>)',
    );
    expect(container.querySelector('[data-mention]')).toBeNull();
    expect(container.querySelector('code')?.textContent).toBe('<@here>');
    expect(container.textContent).toContain('a <@here> b <!here> c');
  });

  it('leaves tokens in code as written', () => {
    const { container } = renderBody(`\`<@${ANN}> <!here>\`\n\n\`\`\`\n<!here>\n\`\`\``);
    expect(container.querySelector('[data-mention]')).toBeNull();
    const codes = container.querySelectorAll('code');
    expect(codes[0]?.textContent).toBe(`<@${ANN}> <!here>`);
    expect(codes[1]?.textContent).toBe('<!here>\n');
  });

  it('keeps mentions inside other formatting and links', () => {
    renderBody(`**<@${ANN}>** and [<@${ANN}>](https://example.com)`);
    expect(screen.getAllByText('@Ann Lee')).toHaveLength(2);
    expect(screen.getByRole('link')).toHaveTextContent('@Ann Lee');
  });

  it('is off without the `mentions` prop: documents keep the text', () => {
    const { container } = renderBody(`<@${ANN}>`, false);
    expect(container.querySelector('[data-mention]')).toBeNull();
    expect(container.textContent).toBe(`<@${ANN}>`);
  });

  it('does not let a body forge a mention span with raw HTML', () => {
    const { container } = renderBody(`<span data-mention="user" data-user-id="${ANN}">x</span>`);
    expect(container.querySelector('[data-mention]')).toBeNull();
  });
});
