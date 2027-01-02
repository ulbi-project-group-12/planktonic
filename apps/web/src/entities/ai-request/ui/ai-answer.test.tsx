import type { ComponentProps } from 'react';
import { createEvent, fireEvent, screen, within } from '@testing-library/react';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import { describe, expect, it, vi } from 'vitest';
import type { AiCitation } from '@app/contracts';
import { aiRequestMock } from '@/shared/api-mocks';
import { renderWithIntl } from '@/shared/lib/testing';
import { AiAnswer } from './ai-answer';

const ID = '019a8f00-0000-7000-8000-000000000302';
const URL_IN_APP = `/workspaces/team/channels/1?message=${ID}&thread=2`;
const base = { n: 1, sourceType: 'MESSAGE', sourceId: ID } as const;

const available = (over: { url?: string; n?: number; text?: string } = {}): AiCitation => ({
  ...base,
  state: 'AVAILABLE',
  url: URL_IN_APP,
  text: 'We move the launch',
  ...over,
});
const deleted: AiCitation = { ...base, state: 'DELETED' };
const noAccess: AiCitation = { ...base, state: 'NO_ACCESS' };

const answer = (citations: AiCitation[], text = 'Friday [1].') => (
  <AiAnswer result={{ text, citations }} />
);
const rows = () => within(screen.getByRole('list', { name: 'Sources' })).getAllByRole('listitem');

describe('AiAnswer', () => {
  it('links the mark and the row to the source, in the same tab', () => {
    renderWithIntl(answer([available()]));

    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([URL_IN_APP, URL_IN_APP]);
    for (const link of links) expect(link).not.toHaveAttribute('target');
    expect(links[0]).toHaveAccessibleName('Source 1: Message');
    expect(links[1]).toHaveAccessibleName('Message We move the launch');
  });

  it.each([
    ['TASK', 'Task'],
    ['DECISION', 'Decision'],
    ['STANDUP_ANSWER', 'Standup answer'],
  ] as const)('names a source of type %s, also without an excerpt', (sourceType, name) => {
    renderWithIntl(answer([{ ...available({ text: ' ' }), sourceType }]));

    expect(within(rows()[0]!).getByRole('link')).toHaveAccessibleName(name);
  });

  it('shows the excerpt as it is, not as Markdown', () => {
    renderWithIntl(answer([available({ text: '**a** [b](https://evil.example) <img src=x>' })]));

    expect(rows()[0]).toHaveTextContent('**a** [b](https://evil.example) <img src=x>');
  });

  it.each([
    ['deleted', deleted, 'The source was deleted', 'Source 1: deleted'],
    ['forbidden', noAccess, 'You can’t open this source', 'Source 1: no access'],
  ])('says that a source is %s and leads nowhere', (_name, citation, row, mark) => {
    const { container } = renderWithIntl(answer([citation]));

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(rows()[0]).toHaveTextContent(`1${row}`);
    expect(screen.getByText(mark)).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(ID);
  });

  it('shows the same for a forbidden source of any type', () => {
    const { container, rerender } = renderWithIntl(answer([noAccess]));
    const message = container.textContent;
    rerender(answer([{ ...noAccess, sourceType: 'DECISION' }]));

    expect(container.textContent).toBe(message);
  });

  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/a/..//evil.example',
    'javascript:alert(1)',
    '',
  ])('takes the address %j for no access', (url) => {
    const { container } = renderWithIntl(answer([available({ url })]));

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(rows()[0]).toHaveTextContent('You can’t open this source');
    expect(container).not.toHaveTextContent('We move the launch');
  });

  it('lists the sources by number, and leaves a number without a source as text', () => {
    renderWithIntl(answer([available({ n: 10 }), available({ n: 2 })], 'A [10], b [2], c [7].'));

    expect(rows().map((row) => row.firstChild?.textContent)).toEqual(['2', '10']);
    expect(screen.getByText(/c \[7\]\./)).toBeInTheDocument();
  });

  it('shows no list without sources', () => {
    renderWithIntl(answer([], 'Not enough data.'));

    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText('Sources')).not.toBeInTheDocument();
  });

  it('links to nothing but its sources, whatever the text says', () => {
    const { result } = aiRequestMock('done');
    const { container } = renderWithIntl(<AiAnswer result={result!} />);

    const [source] = result!.citations;
    const url = source?.state === 'AVAILABLE' ? source.url : '';
    expect(result?.text).toContain('](https://evil.example');
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      url,
      url,
    ]);
    expect(container.querySelector('img, [src], [srcset], [style]')).toBeNull();
    expect(container.innerHTML).not.toContain('evil');
  });

  // The server strips these (UL-416); an answer that came through all the same opens and loads nothing.
  it.each([
    '[details](https://evil.example/?q=word)',
    '![chart](https://evil.example/word.png)',
    '[details][ref]\n\n[ref]: https://evil.example',
    '<https://evil.example> www.evil.example a@evil.example',
    '<a href="https://evil.example">x</a> <img src="https://evil.example/x.png">',
    '[details](//evil.example) [details](/\\evil.example) [write](mailto:a@evil.example)',
  ])('opens and loads nothing for %j', (text) => {
    const { container } = renderWithIntl(answer([], text));

    expect(container).not.toBeEmptyDOMElement();
    expect(container.querySelector('a, img, [href], [src], [srcset], [style]')).toBeNull();
  });

  it('changes a source in its place when a later read says so', () => {
    const { rerender } = renderWithIntl(answer([available(), available({ n: 2 })], '[1] [2]'));
    const before = rows();
    const second = within(before[1]!).getByRole('link');
    expect(before[0]).toHaveClass('min-h-10');

    rerender(answer([noAccess, available({ n: 2 })], '[1] [2]'));
    expect(rows()).toEqual(before);
    expect(rows()[0]).toBe(before[0]);
    expect(rows()[0]).toHaveTextContent('You can’t open this source');
    expect(within(rows()[1]!).getByRole('link')).toBe(second);
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('tells the caller when a source is opened here, not when it goes to a new tab', () => {
    const onNavigate = vi.fn();
    const push = vi.fn();
    const router = { push, pathname: '/', asPath: '/', query: {} };
    renderWithIntl(
      // The link navigates only where there is a router.
      <RouterContext value={router as unknown as ComponentProps<typeof RouterContext>['value']}>
        <AiAnswer
          result={{ text: 'Friday [1].', citations: [available()] }}
          onNavigate={onNavigate}
        />
      </RouterContext>,
    );
    const links = screen.getAllByRole('link');

    for (const link of links) {
      const inNewTab = createEvent.click(link, { metaKey: true });
      fireEvent(link, inNewTab);
      expect(inNewTab.defaultPrevented).toBe(false);
    }
    expect(onNavigate).not.toHaveBeenCalled();

    for (const link of links) fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(push.mock.calls.map(([url]: unknown[]) => url)).toEqual([URL_IN_APP, URL_IN_APP]);
  });

  it('speaks Russian', () => {
    renderWithIntl(answer([noAccess]), { locale: 'ru' });

    expect(screen.getByRole('list', { name: 'Источники' })).toHaveTextContent(
      'Вы не можете открыть этот источник',
    );
  });
});
