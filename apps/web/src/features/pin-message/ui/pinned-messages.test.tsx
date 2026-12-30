import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { PinResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { PinnedMessages } from './pinned-messages';

const SLUG = 'team';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876ec0';
const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';

function pin(messageId: string, body: string): PinResponse {
  return {
    channelId: CHANNEL,
    messageId,
    pinnedById: ANN,
    pinnedAt: '2026-12-10T10:00:00.000Z',
    message: {
      id: messageId,
      seq: '1',
      channelId: CHANNEL,
      authorId: ANN,
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body,
      createdAt: '2026-12-10T09:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };
}

const FIRST = pin('0198e99f-5b4d-7b3f-b58f-0e675c876ec5', 'Release checklist');
const SECOND = pin('0198e99f-5b4d-7b3f-b58f-0e675c876ec6', 'Staging password rotation');

function useApi(pins: PinResponse[]) {
  let current = pins;
  const unpinned: string[] = [];
  server.use(
    http.get(`*/api/workspaces/${SLUG}/members`, () =>
      HttpResponse.json([
        { userId: ANN, name: 'Ann', email: 'ann@example.com', role: 'MEMBER', active: true },
      ]),
    ),
    http.get(`*/api/channels/${CHANNEL}/pins`, () => HttpResponse.json({ pins: current })),
    http.delete<{ messageId: string }>(
      `*/api/channels/${CHANNEL}/pins/:messageId`,
      ({ params }) => {
        unpinned.push(params.messageId);
        current = current.filter((item) => item.messageId !== params.messageId);
        return new HttpResponse(null, { status: 204 });
      },
    ),
  );
  return unpinned;
}

function renderPanel(canChange = true) {
  const onJump = vi.fn();
  renderWithApi(
    <PinnedMessages
      workspaceSlug={SLUG}
      channelId={CHANNEL}
      canChange={canChange}
      onJump={onJump}
    />,
    { locale: 'en' },
  );
  return { onJump };
}

describe('PinnedMessages', () => {
  it('keeps its name and hides the count badge from screen readers (UL-853)', async () => {
    useApi([FIRST, SECOND]);
    renderWithApi(
      <PinnedMessages workspaceSlug={SLUG} channelId={CHANNEL} canChange onJump={vi.fn()} />,
    );

    const button = await screen.findByRole('button', { name: 'Pinned (2)' });
    expect(within(button).getByText('2')).toHaveAttribute('aria-hidden', 'true');
    // The count is over the corner at every width: the words, and so the button, keep their width
    // when the pins load, and nothing beside it moves (UL-1081).
    expect(within(button).getByText('Pinned')).toHaveAttribute('aria-hidden', 'true');
    expect(within(button).getByText('2')).not.toHaveClass('desktop-s:hidden');
    // A wide button has words: the count sits out over the corner, clear of them.
    expect(within(button).getByText('2')).toHaveClass('desktop-s:-top-2', 'desktop-s:-right-2');
  });

  it('shows the count, lists the pins and goes to the chosen message', async () => {
    useApi([SECOND, FIRST]);
    const { onJump } = renderPanel();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Pinned (2)' }, { timeout: 5000 }));
    const dialog = await screen.findByRole('dialog', { name: 'Pinned messages' });
    const items = within(dialog).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Staging password rotation'),
      expect.stringContaining('Release checklist'),
    ]);

    await user.click(within(items[1]!).getByText('Release checklist'));

    expect(onJump).toHaveBeenCalledWith(FIRST.messageId);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('unpins from the panel', async () => {
    const unpinned = useApi([FIRST]);
    renderPanel();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Pinned (1)' }, { timeout: 5000 }));
    await user.click(await screen.findByRole('button', { name: 'Unpin the message by Ann' }));

    await waitFor(() => {
      expect(unpinned).toEqual([FIRST.messageId]);
    });
    expect(
      await screen.findByText(/No pinned messages yet/, undefined, { timeout: 3000 }),
    ).toBeInTheDocument();
  });

  it('offers no unpinning in an archived channel', async () => {
    useApi([FIRST]);
    renderPanel(false);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Pinned (1)' }, { timeout: 5000 }));
    await screen.findByText('Release checklist');

    expect(screen.queryByRole('button', { name: /Unpin/ })).not.toBeInTheDocument();
  });
});
