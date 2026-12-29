import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse, ScheduledMessageResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { resetComposerDrafts } from '../model/composer-drafts';
import { toLocalInputValue } from '../model/scheduled-messages';
import { ChannelLeaveDialog } from './channel-leave-dialog';
import { MessageDeleteDialog } from './message-delete-dialog';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

const CHANNEL = '00000000-0000-7000-8000-000000000001';

const NETWORK = 'Check your internet connection and try again.';

const message: MessageResponse = {
  id: '00000000-0000-7000-8000-000000000101',
  seq: '1',
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-0000000000a1',
  clientMsgId: '00000000-0000-7000-8000-000000000201',
  body: 'keep me',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const scheduled: ScheduledMessageResponse = {
  id: '019a8f00-0000-7000-8000-0000000000aa',
  channelId: CHANNEL,
  clientMsgId: '019a8f00-0000-7000-8000-000000000004',
  body: 'good morning',
  sendAt: '2099-12-11T06:00:00.000Z',
  status: 'pending',
  failureCode: null,
  createdAt: '2026-12-10T18:00:00.000Z',
};

beforeEach(() => {
  resetComposerDrafts();
  replace.mockReset();
});

describe('a window of the channel confirmed without a network (UL-843)', () => {
  it('says that the message was not deleted, and closes', async () => {
    const onClose = vi.fn();
    const onDeleted = vi.fn();
    const user = userEvent.setup();
    renderWithApi(
      <MessageDeleteDialog
        channelId={CHANNEL}
        message={message}
        onClose={onClose}
        onDeleted={onDeleted}
      />,
    );
    const network = goOffline(server);
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't delete the message. Try again.",
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(await network.comeBack()).toEqual([]);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('says that the channel was not left, and closes', async () => {
    const user = userEvent.setup();
    renderWithApi(<ChannelLeaveDialog workspaceSlug="acme" channelId={CHANNEL} />);
    await user.click(screen.getByRole('button', { name: 'Leave channel' }));
    const network = goOffline(server);
    await user.click(screen.getByRole('button', { name: 'Leave' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t leave the channel.');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(await network.comeBack()).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  describe('of a scheduled message', () => {
    const openList = async () => {
      server.use(
        http.get('*/api/scheduled-messages', () =>
          HttpResponse.json({ scheduledMessages: [scheduled] }),
        ),
      );
      const user = userEvent.setup();
      renderWithApi(
        <>
          <ScheduledMessagesPanel workspaceSlug="acme" channelId={CHANNEL} />
          <Toaster />
        </>,
      );
      await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
      await screen.findByText('good morning');
      return user;
    };

    it('keeps the chosen time, and closes', async () => {
      const user = await openList();
      await user.click(screen.getByRole('button', { name: 'Reschedule' }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Reschedule message' }));
      const time = dialog.getByLabelText('Send date and time');
      await user.clear(time);
      const chosen = toLocalInputValue(new Date(Date.now() + 48 * 60 * 60 * 1000));
      await user.type(time, chosen);
      const network = goOffline(server);
      await user.click(dialog.getByRole('button', { name: 'Reschedule' }));

      await waitFor(() => {
        expect(time).toHaveAccessibleDescription(expect.stringContaining(NETWORK));
        expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
      });
      expect(time).toHaveValue(chosen);
      await user.click(dialog.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(
          screen.queryByRole('dialog', { name: 'Reschedule message' }),
        ).not.toBeInTheDocument();
      });
      expect(await network.comeBack()).toEqual([]);
    });

    it.each(['Send now', 'Delete'])(
      'tells that «%s» failed, and lets go of the row',
      async (name) => {
        const user = await openList();
        const network = goOffline(server);
        await user.click(screen.getByRole('button', { name }));

        expect(await screen.findByText('That did not work')).toBeInTheDocument();
        expect(screen.getByText(NETWORK)).toBeInTheDocument();
        await waitFor(() => {
          expect(screen.getByRole('button', { name })).toBeEnabled();
        });
        expect(screen.getByText('good morning')).toBeInTheDocument();
        expect(await network.comeBack()).toEqual([]);
      },
    );
  });
});
