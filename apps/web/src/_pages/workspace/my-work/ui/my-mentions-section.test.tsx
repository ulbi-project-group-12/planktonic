import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import {
  type ListMyMentionsResponse,
  MY_MENTION_EXCERPT_LENGTH,
  type MyMention,
} from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import { getMentionListMineQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { MyMentionsSection } from './my-mentions-section';

const SLUG = 'team';
const URL_PATTERN = `*/api/workspaces/${SLUG}/my-mentions`;
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000009';
const ROOT = '00000000-0000-7000-8000-00000000000f';
const CURSOR = '2026-12-10T10:00:00.000Z_00000000-0000-7000-8000-0000000000a1';

const messageId = (n: number) => `00000000-0000-7000-8000-0000000000b${String(n)}`;

function mention(
  n: number,
  excerpt: string,
  {
    message,
    ...rest
  }: Partial<Omit<MyMention, 'message'>> & { message?: Partial<MyMention['message']> } = {},
): MyMention {
  return {
    id: `00000000-0000-7000-8000-0000000000a${String(n)}`,
    kind: 'USER',
    createdAt: '2026-12-10T10:00:00.000Z',
    channel: { id: CHANNEL, name: 'general', type: 'PUBLIC' },
    ...rest,
    message: {
      id: messageId(n),
      channelId: CHANNEL,
      seq: String(n),
      threadRootId: null,
      excerpt,
      author: { id: AUTHOR, name: 'Ann Lee' },
      ...message,
    },
  };
}

function serve(items: MyMention[], nextCursor: string | null = null) {
  const page: ListMyMentionsResponse = { items, nextCursor };
  server.use(http.get(URL_PATTERN, () => HttpResponse.json(page)));
}

/** The first page, and `older` for the request that carries its cursor. */
function servePages(first: MyMention[], older: () => Response) {
  server.use(
    http.get(URL_PATTERN, ({ request }) =>
      new URL(request.url).searchParams.get('cursor') === CURSOR
        ? older()
        : HttpResponse.json({ items: first, nextCursor: CURSOR }),
    ),
  );
}

function refuse(status: number) {
  server.use(
    http.get(URL_PATTERN, () =>
      HttpResponse.json(
        { statusCode: status, code: 'workspace.not_found', message: 'Workspace not found' },
        { status },
      ),
    ),
  );
}

const render = () => renderWithApi(<MyMentionsSection workspaceSlug={SLUG} />);

describe('MyMentionsSection (UL-311)', () => {
  it('shows a mentioned name with markup characters literally (UL-846)', async () => {
    serve([mention(1, '@<b>*Ann*</b> look')]);
    const { container } = render();
    expect(await screen.findByText('@<b>*Ann*</b> look')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
  });

  it('shows that it loads, then who mentioned me, where, when and the start of the text', async () => {
    serve([mention(1, 'Look at this')]);
    render();
    expect(screen.getByRole('status', { name: 'Loading your mentions' })).toBeInTheDocument();

    expect(await screen.findByRole('heading', { name: 'Mentions', level: 2 })).toBeInTheDocument();
    const row = within(screen.getByRole('link', { name: /^Ann Lee #general .* Look at this$/ }));
    expect(row.getByText(/2026/)).toHaveAttribute('datetime', '2026-12-10T10:00:00.000Z');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show older mentions' })).not.toBeInTheDocument();
  });

  it('links a channel message by its number, and a thread reply by its thread', async () => {
    serve([
      mention(7, 'In the channel'),
      mention(8, 'In a thread', { message: { seq: null, threadRootId: ROOT } }),
    ]);
    render();

    expect(await screen.findByRole('link', { name: /In the channel/ })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${CHANNEL}?aroundSeq=7`,
    );
    expect(screen.getByRole('link', { name: /In a thread/ })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${CHANNEL}?message=${messageId(8)}&thread=${ROOT}`,
    );
  });

  it('names a conversation by its kind, marks @here and a cut text, and keeps markup as text', async () => {
    serve([
      mention(1, 'direct', { channel: { id: CHANNEL, name: null, type: 'DM' } }),
      mention(2, 'group', { channel: { id: CHANNEL, name: null, type: 'GROUP' } }),
      mention(3, 'x'.repeat(MY_MENTION_EXCERPT_LENGTH), { kind: 'HERE' }),
      mention(4, '<img src=x alt=boo>'),
    ]);
    render();

    expect(await screen.findByRole('link', { name: /Direct message .*direct$/ })).toBeVisible();
    expect(screen.getByRole('link', { name: /Group conversation .*group$/ })).toBeVisible();
    expect(
      screen.getByRole('link', { name: /Mentioned everyone in the channel x+…$/ }),
    ).toBeVisible();
    expect(screen.getByText('<img src=x alt=boo>')).toBeVisible();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('is translated', async () => {
    serve([]);
    renderWithApi(<MyMentionsSection workspaceSlug={SLUG} />, { locale: 'ru' });
    expect(await screen.findByRole('heading', { name: 'Упоминания' })).toBeInTheDocument();
  });

  it('says so when nobody mentioned me', async () => {
    serve([]);
    render();
    expect(await screen.findByText(/Nobody has mentioned you/)).toBeInTheDocument();
  });

  it('adds the older mentions and moves the focus to the first of them', async () => {
    servePages([mention(1, 'newest')], () =>
      HttpResponse.json({ items: [mention(2, 'older'), mention(3, 'oldest')], nextCursor: null }),
    );
    render();

    await userEvent.click(await screen.findByRole('button', { name: 'Show older mentions' }));

    const older = await screen.findByRole('link', { name: /older$/ });
    expect(screen.getAllByRole('link')).toHaveLength(3);
    expect(screen.getAllByRole('link')[0]).toHaveTextContent('newest');
    await waitFor(() => {
      expect(older).toHaveFocus();
    });
    expect(screen.queryByRole('button', { name: 'Show older mentions' })).not.toBeInTheDocument();
  });

  it('keeps the list when older mentions fail to load, and the button tries again', async () => {
    let fail = true;
    servePages([mention(1, 'newest')], () =>
      fail
        ? HttpResponse.json(null, { status: 500 })
        : HttpResponse.json({ items: [mention(2, 'older')], nextCursor: null }),
    );
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Show older mentions' }));
    expect(await screen.findByText('Couldn’t load older mentions')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /newest/ })).toBeInTheDocument();

    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Show older mentions' }));
    expect(await screen.findByRole('link', { name: /older$/ })).toBeInTheDocument();
    expect(screen.queryByText('Couldn’t load older mentions')).not.toBeInTheDocument();
  });

  it('leaves the focus alone on a refresh after an empty older page', async () => {
    servePages([mention(1, 'newest')], () => HttpResponse.json({ items: [], nextCursor: null }));
    const { queryClient } = render();
    await userEvent.click(await screen.findByRole('button', { name: 'Show older mentions' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Show older mentions' })).not.toBeInTheDocument();
    });
    expect(document.body).toHaveFocus();

    serve([mention(2, 'brand new'), mention(1, 'newest')]);
    await act(() => queryClient.invalidateQueries({ queryKey: getMentionListMineQueryKey(SLUG) }));

    expect(await screen.findByRole('link', { name: /brand new/ })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it('offers a retry when the list fails to load', async () => {
    server.use(http.get(URL_PATTERN, () => HttpResponse.error()));
    render();
    expect(await screen.findByText('Couldn’t load your mentions.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Mentions' })).toBeInTheDocument();

    serve([mention(1, 'back again')]);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: /back again/ })).toBeInTheDocument();
  });

  it('keeps the loaded mentions under a warning when only a refresh fails', async () => {
    serve([mention(1, 'still here')]);
    const { queryClient } = render();
    expect(await screen.findByRole('link', { name: /still here/ })).toBeInTheDocument();

    server.use(http.get(URL_PATTERN, () => HttpResponse.error()));
    await act(() => queryClient.invalidateQueries({ queryKey: getMentionListMineQueryKey(SLUG) }));

    expect(await screen.findByText('Couldn’t refresh your mentions')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /still here/ })).toBeInTheDocument();
  });

  it.each([404, 403])(
    'disappears when the workspace answers %i, and a later failure does not bring it back',
    async (status) => {
      serve([mention(1, 'secret plan')]);
      const { queryClient, container } = render();
      expect(await screen.findByRole('link', { name: /secret plan/ })).toBeInTheDocument();

      refuse(status);
      const refresh = () =>
        act(() => queryClient.invalidateQueries({ queryKey: getMentionListMineQueryKey(SLUG) }));
      await refresh();
      await waitFor(() => {
        // Only the place of the section is left; `empty:hidden` takes it out of the layout.
        expect(container.firstElementChild).toBeEmptyDOMElement();
      });

      server.use(http.get(URL_PATTERN, () => HttpResponse.error()));
      await refresh();
      expect(await screen.findByText('Couldn’t load your mentions.')).toBeInTheDocument();
      expect(screen.queryByText('secret plan')).not.toBeInTheDocument();
    },
  );

  describe('after the channel of every row is lost (UL-854)', () => {
    /** The list with one row, then the event; the read that follows waits for its answer. */
    async function loseChannel() {
      server.use(
        http.get(URL_PATTERN, () =>
          HttpResponse.json({ items: [mention(1, 'secret plan')], nextCursor: null }),
        ),
      );
      const { queryClient } = render();
      expect(await screen.findByText('secret plan')).toBeInTheDocument();
      const read = Promise.withResolvers<Response>();
      server.use(http.get(URL_PATTERN, () => read.promise));
      let applied = Promise.resolve();
      act(() => {
        applied = applyChannelRemoved(queryClient, { channelIds: [CHANNEL] });
      });
      await waitFor(() => {
        expect(screen.queryByText('secret plan')).not.toBeInTheDocument();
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
      expect(screen.getByText(/Nobody has mentioned you/)).toHaveClass('invisible');

      await answer(HttpResponse.json({ items: [], nextCursor: null }));

      await waitFor(() => {
        expect(screen.getByText(/Nobody has mentioned you/)).not.toHaveClass('invisible');
      });
    });

    it('offers a retry instead when the read fails', async () => {
      const { answer } = await loseChannel();
      await answer(HttpResponse.json(null, { status: 500 }));

      expect(await screen.findByText('Couldn’t refresh your mentions')).toBeInTheDocument();
      expect(screen.getByText(/Nobody has mentioned you/)).toHaveClass('invisible');
      expect(screen.queryByText('secret plan')).not.toBeInTheDocument();

      server.use(http.get(URL_PATTERN, () => HttpResponse.json({ items: [], nextCursor: null })));
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => {
        expect(screen.getByText(/Nobody has mentioned you/)).not.toHaveClass('invisible');
      });
      expect(screen.queryByText('Couldn’t refresh your mentions')).not.toBeInTheDocument();
    });

    it('keeps the text of an empty list while the focus of the window reads it again', async () => {
      const { queryClient, answer } = await loseChannel();
      await answer(HttpResponse.json({ items: [], nextCursor: null }));
      await waitFor(() => {
        expect(screen.getByText(/Nobody has mentioned you/)).not.toHaveClass('invisible');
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
      expect(screen.getByText(/Nobody has mentioned you/)).not.toHaveClass('invisible');
      read.resolve(HttpResponse.json({ items: [], nextCursor: null }));
      await act(() => refetched);
      expect(screen.getByText(/Nobody has mentioned you/)).not.toHaveClass('invisible');
    });
  });
});
