import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import type { ListSavedMessagesResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { SavedMessagesList } from './saved-messages-list';

const SLUG = 'team';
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
  server.use(
    http.get(`*/api/workspaces/${SLUG}/saved-messages`, () => HttpResponse.json(response)),
  );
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
});
