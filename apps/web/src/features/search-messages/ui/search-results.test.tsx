import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { SearchMessagesResponse } from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { SearchResults } from './search-results';

const SLUG = 'acme';
const URL_PATTERN = `*/api/workspaces/${SLUG}/search/messages`;

function hit(index: number, text = `deploy note ${String(index)}`) {
  return {
    id: `0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a${String(index).padStart(2, '0')}`,
    seq: String(index) as string | null,
    threadRootId: null as string | null,
    channel: {
      id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b00',
      name: 'general',
      type: 'PUBLIC' as const,
      projectKey: 'WEB',
    },
    author: { id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4c00', name: 'Ada' },
    createdAt: '2026-12-10T10:00:00.000Z',
    editedAt: null,
    text,
    fragments: [{ text, match: false }],
  };
}

function page(body: Partial<SearchMessagesResponse>): SearchMessagesResponse {
  return { items: [], nextCursor: null, approximate: false, ...body };
}

describe('SearchResults', () => {
  it('asks for a query before searching and sends no request', () => {
    const request = vi.fn();
    server.use(
      http.get(URL_PATTERN, () => {
        request();
        return HttpResponse.json(page({}));
      }),
    );
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="" />);
    expect(screen.getByText(/Type a query/)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it('shows author, channel and text of each hit, the text as plain text', async () => {
    const script = '<script>alert(1)</script> <img src=x onerror=alert(2)>';
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1, script)] }))));
    const { container } = renderWithApi(<SearchResults workspaceSlug={SLUG} q="alert" />);

    expect(await screen.findByText(script)).toBeInTheDocument();
    expect(container.querySelector('script, img')).toBeNull();
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '#general' })).toHaveAttribute(
      'href',
      '/workspaces/acme/channels/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b00',
    );
  });

  it('shows a mentioned name with markup characters literally (UL-846)', async () => {
    const text = '@<b>*Ann*</b> deploy';
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1, text)] }))));
    const { container } = renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
  });

  it('highlights the matched words in <mark>, keeping markup in the text as text (UL-365)', async () => {
    const fragments = [
      { text: '<script>alert(1)</script> ', match: false },
      { text: 'deploy', match: true },
      { text: ' <b>now</b>', match: false },
    ];
    const text = fragments.map((fragment) => fragment.text).join('');
    server.use(
      http.get(URL_PATTERN, () =>
        HttpResponse.json(page({ items: [{ ...hit(1, text), fragments }] })),
      ),
    );
    const { container } = renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);

    const mark = await screen.findByText('deploy');
    expect(mark.tagName).toBe('MARK');
    expect(container.querySelectorAll('mark')).toHaveLength(1);
    expect(container.querySelector('script, b')).toBeNull();
    expect(mark.parentElement).toHaveTextContent(text);
  });

  it('links each hit to the message in its channel (UL-366)', async () => {
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(7)] }))));
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    expect(await screen.findByRole('link', { name: 'Open in channel' })).toHaveAttribute(
      'href',
      '/workspaces/acme/channels/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b00?aroundSeq=7',
    );
    expect(screen.queryByText('Reply in a thread')).toBeNull();
  });

  it('links a reply to its thread on that reply and says what it is (UL-916)', async () => {
    const root = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4d00';
    const reply = { ...hit(7), seq: null, threadRootId: root };
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [reply] }))));
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    expect(await screen.findByRole('link', { name: 'Open in channel' })).toHaveAttribute(
      'href',
      `/workspaces/acme/channels/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b00?message=${reply.id}&thread=${root}`,
    );
    expect(screen.getByText('Reply in a thread')).toBeInTheDocument();
  });

  it('asks for the replies too (UL-916)', async () => {
    let replies: string | null = null;
    server.use(
      http.get(URL_PATTERN, ({ request }) => {
        replies = new URL(request.url).searchParams.get('replies');
        return HttpResponse.json(page({}));
      }),
    );
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    await waitFor(() => {
      expect(replies).toBe('true');
    });
  });

  it('sends the query as it was typed', async () => {
    let q: string | null = null;
    server.use(
      http.get(URL_PATTERN, ({ request }) => {
        q = new URL(request.url).searchParams.get('q');
        return HttpResponse.json(page({}));
      }),
    );
    renderWithApi(<SearchResults workspaceSlug={SLUG} q={'"deploy" -staging & co'} />);
    await waitFor(() => {
      expect(q).toBe('"deploy" -staging & co');
    });
  });

  it('says nothing was found for an empty answer', async () => {
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({}))));
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="и the" />);
    expect(await screen.findByText(/Nothing found for “и the”/)).toBeInTheDocument();
  });

  it('says the hits are approximate when the server says so', async () => {
    server.use(
      http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1)], approximate: true }))),
    );
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deplo" />);
    expect(await screen.findByText(/Showing similar messages/)).toBeInTheDocument();
  });

  it('shows an error with a retry', async () => {
    server.use(
      http.get(URL_PATTERN, () =>
        HttpResponse.json(
          { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
          { status: 500 },
        ),
      ),
    );
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it.each([
    [422, 'search.timeout', 'The search took too long. Add a word, or choose a channel or dates.'],
    [429, 'request.rate_limited', 'You are going too fast. Try again in a few seconds.'],
  ])(
    'says why a %i refused the search and repeats it only on a press',
    async (status, code, text) => {
      const request = vi.fn();
      server.use(
        http.get(URL_PATTERN, () => {
          request();
          return request.mock.calls.length === 1
            ? HttpResponse.json({ statusCode: status, code, message: 'refused' }, { status })
            : HttpResponse.json(page({ items: [hit(1)] }));
        }),
      );
      // The app's own client, which repeats a 5xx by itself.
      renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />, {
        queryClient: createQueryClient(),
      });
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(request).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('deploy note 1')).toBeInTheDocument();
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('loads the next page with the cursor of the previous one', async () => {
    const cursors: (string | null)[] = [];
    server.use(
      http.get(URL_PATTERN, ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        return HttpResponse.json(
          cursor === null
            ? page({ items: [hit(1)], nextCursor: 'next-1' })
            : page({ items: [hit(2)] }),
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);

    await user.click(await screen.findByRole('button', { name: 'Show more' }));

    expect(await screen.findByText('deploy note 2')).toBeInTheDocument();
    expect(screen.getByText('deploy note 1')).toBeInTheDocument();
    expect(cursors).toEqual([null, 'next-1']);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  describe('after the channel of every row is lost (UL-854)', () => {
    /** The list with one row, then the event; the read that follows waits for its answer. */
    async function loseChannel() {
      server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1)] }))));
      const { queryClient } = renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
      expect(await screen.findByText('deploy note 1')).toBeInTheDocument();
      const read = Promise.withResolvers<Response>();
      server.use(http.get(URL_PATTERN, () => read.promise));
      let applied = Promise.resolve();
      act(() => {
        applied = applyChannelRemoved(queryClient, { channelIds: [hit(1).channel.id] });
      });
      await waitFor(() => {
        expect(screen.queryByText('deploy note 1')).not.toBeInTheDocument();
      });
      const answer = async (response: Response) => {
        read.resolve(response);
        await act(() => applied);
      };
      return { queryClient, answer };
    }

    it('says that there is nothing only once the server has', async () => {
      const { answer } = await loseChannel();
      // The text keeps its place, unseen, so that nothing moves when it appears.
      expect(screen.getByText(/Nothing found for/)).toHaveClass('invisible');

      await answer(HttpResponse.json(page({})));

      await waitFor(() => {
        expect(screen.getByText(/Nothing found for/)).not.toHaveClass('invisible');
      });
    });

    it('offers a retry instead when the read fails', async () => {
      const { answer } = await loseChannel();
      await answer(HttpResponse.json(null, { status: 500 }));

      expect(await screen.findByText('Search failed.')).toBeInTheDocument();
      expect(screen.queryByText(/Nothing found for/)).not.toBeInTheDocument();
      expect(screen.queryByText('deploy note 1')).not.toBeInTheDocument();

      server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({}))));
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => {
        expect(screen.getByText(/Nothing found for/)).not.toHaveClass('invisible');
      });
      expect(screen.queryByText('Search failed.')).not.toBeInTheDocument();
    });

    it('keeps the text of an empty list while the focus of the window reads it again', async () => {
      const { queryClient, answer } = await loseChannel();
      await answer(HttpResponse.json(page({})));
      await waitFor(() => {
        expect(screen.getByText(/Nothing found for/)).not.toHaveClass('invisible');
      });

      const read = Promise.withResolvers<Response>();
      const asked = Promise.withResolvers<undefined>();
      server.use(
        http.get(URL_PATTERN, () => {
          asked.resolve(undefined);
          return read.promise;
        }),
      );
      let refetched: Promise<unknown> = Promise.resolve();
      act(() => {
        refetched = queryClient.refetchQueries();
      });
      await act(() => asked.promise);
      expect(screen.getByText(/Nothing found for/)).not.toHaveClass('invisible');
      read.resolve(HttpResponse.json(page({})));
      await act(() => refetched);
      expect(screen.getByText(/Nothing found for/)).not.toHaveClass('invisible');
    });
  });

  it('keeps the hits and offers a retry under them when only a refresh fails (UL-854)', async () => {
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1)] }))));
    const { queryClient } = renderWithApi(<SearchResults workspaceSlug={SLUG} q="deploy" />);
    expect(await screen.findByText('deploy note 1')).toBeInTheDocument();

    server.use(http.get(URL_PATTERN, () => HttpResponse.json(null, { status: 500 })));
    await act(() => queryClient.refetchQueries());

    expect(await screen.findByText('Search failed.')).toBeInTheDocument();
    expect(screen.getByText('deploy note 1')).toBeInTheDocument();
    server.use(http.get(URL_PATTERN, () => HttpResponse.json(page({ items: [hit(1)] }))));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.queryByText('Search failed.')).not.toBeInTheDocument();
    });
  });
});
