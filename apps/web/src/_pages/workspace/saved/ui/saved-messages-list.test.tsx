import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import type { ListSavedMessagesResponse } from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { SavedMessagesList } from './saved-messages-list';

const SLUG = 'team';
const URL_PATTERN = `*/api/workspaces/${SLUG}/saved-messages`;
const CHANNEL = '00000000-0000-7000-8000-000000000001';

function item(
  id: string,
  body: string,
  deleted = false,
): ListSavedMessagesResponse['items'][number] {
  return {
    savedAt: '2026-12-10T10:00:00.000Z',
    channel: { id: CHANNEL, type: 'PUBLIC', name: 'general', projectKey: 'WEB' },
    message: {
      id,
      seq: '1',
      channelId: CHANNEL,
      authorId: '00000000-0000-7000-8000-000000000009',
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body: deleted ? '' : body,
      createdAt: '2026-12-10T09:00:00.000Z',
      version: deleted ? 2 : 1,
      editedAt: null,
      deletedAt: deleted ? '2026-12-10T09:30:00.000Z' : null,
      deletedByModerator: false,
    },
  };
}

function serve(response: ListSavedMessagesResponse) {
  server.use(http.get(URL_PATTERN, () => HttpResponse.json(response)));
}

describe('SavedMessagesList (UL-250)', () => {
  it('shows each saved message with its channel and a link to it', async () => {
    const id = '00000000-0000-7000-8000-00000000000a';
    serve({ items: [item(id, 'Ship it on Friday')], nextCursor: null });
    renderWithApi(<SavedMessagesList workspaceSlug={SLUG} />);

    expect(await screen.findByText('Ship it on Friday')).toBeInTheDocument();
    expect(screen.getByText('# general')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in channel' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${CHANNEL}?message=${id}`,
    );
    expect(screen.queryByRole('button', { name: 'Show older' })).not.toBeInTheDocument();
  });

  it('shows a deleted message as deleted, without text', async () => {
    serve({
      items: [item('00000000-0000-7000-8000-00000000000b', 'secret', true)],
      nextCursor: null,
    });
    renderWithApi(<SavedMessagesList workspaceSlug={SLUG} />);
    expect(await screen.findByText('Message deleted')).toBeInTheDocument();
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
  });

  it('says so when nothing is saved, and offers older pages when there are more', async () => {
    serve({ items: [], nextCursor: null });
    const { unmount } = renderWithApi(<SavedMessagesList workspaceSlug={SLUG} />);
    expect(await screen.findByText(/Nothing saved yet/)).toBeInTheDocument();
    unmount();

    serve({
      items: [item('00000000-0000-7000-8000-00000000000c', 'first page')],
      nextCursor: '2026-12-10T10:00:00.000Z_00000000-0000-7000-8000-00000000000c',
    });
    renderWithApi(<SavedMessagesList workspaceSlug={SLUG} />);
    expect(await screen.findByRole('button', { name: 'Show older' })).toBeInTheDocument();
  });

  describe('after the channel of every row is lost (UL-854)', () => {
    /** The list with one row, then the event; the read that follows waits for its answer. */
    async function loseChannel() {
      server.use(
        http.get(URL_PATTERN, () =>
          HttpResponse.json({
            items: [item('00000000-0000-7000-8000-00000000000a', 'secret plan')],
            nextCursor: null,
          }),
        ),
      );
      const { queryClient } = renderWithApi(<SavedMessagesList workspaceSlug={SLUG} />);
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
      expect(screen.getByText(/Nothing saved yet/)).toHaveClass('invisible');

      await answer(HttpResponse.json({ items: [], nextCursor: null }));

      await waitFor(() => {
        expect(screen.getByText(/Nothing saved yet/)).not.toHaveClass('invisible');
      });
    });

    it('offers a retry instead when the read fails', async () => {
      const { answer } = await loseChannel();
      await answer(HttpResponse.json(null, { status: 500 }));

      expect(await screen.findByText('Couldn’t load saved messages.')).toBeInTheDocument();
      expect(screen.queryByText(/Nothing saved yet/)).not.toBeInTheDocument();
      expect(screen.queryByText('secret plan')).not.toBeInTheDocument();

      server.use(http.get(URL_PATTERN, () => HttpResponse.json({ items: [], nextCursor: null })));
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => {
        expect(screen.getByText(/Nothing saved yet/)).not.toHaveClass('invisible');
      });
      expect(screen.queryByText('Couldn’t load saved messages.')).not.toBeInTheDocument();
    });

    it('keeps the text of an empty list while the focus of the window reads it again', async () => {
      const { queryClient, answer } = await loseChannel();
      await answer(HttpResponse.json({ items: [], nextCursor: null }));
      await waitFor(() => {
        expect(screen.getByText(/Nothing saved yet/)).not.toHaveClass('invisible');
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
      expect(screen.getByText(/Nothing saved yet/)).not.toHaveClass('invisible');
      read.resolve(HttpResponse.json({ items: [], nextCursor: null }));
      await act(() => refetched);
      expect(screen.getByText(/Nothing saved yet/)).not.toHaveClass('invisible');
    });
  });
});
