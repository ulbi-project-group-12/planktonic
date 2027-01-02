import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { aiProviderMock, aiSettingsMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { openReconnectingList, resetReconnectsAround } from '@/shared/lib/testing';
import { WorkspaceAiSection } from './workspace-ai-section';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const SLUG = 'ai-team';

resetReconnectsAround();

beforeEach(() => {
  server.use(
    http.get(`*/api/workspaces/${SLUG}`, () =>
      HttpResponse.json({
        id: 'ws-1',
        name: 'Team',
        slug: SLUG,
        role: 'OWNER',
        canCreateProject: true,
      }),
    ),
  );
});

const open = () =>
  openReconnectingList({
    name: 'AI settings',
    url: `/api/workspaces/${SLUG}/ai-settings`,
    body: aiSettingsMock(aiProviderMock()),
    ui: <WorkspaceAiSection workspaceSlug={SLUG} />,
    useEvents: useChannelAccessEvents,
    shown: /Saved key/,
  });

const isConcealed = () => screen.getByLabelText('API address').closest('.invisible') !== null;

describe('WorkspaceAiSection after a reconnect (UL-538)', () => {
  it('reads again once and stays on the screen after a good answer', async () => {
    const page = await open();
    const before = page.reads.count;
    await page.reconnect();
    expect(isConcealed()).toBe(false);
    await page.answer('good');
    expect(isConcealed()).toBe(false);
    expect(page.reads.count).toBe(before + 1);
  });

  it.each(['broken', 'unreachable'] as const)(
    'hides the old settings when that read fails (%s) and keeps the typed text',
    async (failure) => {
      const page = await open();
      await userEvent.type(screen.getByLabelText('Chat model'), '-typed');
      await userEvent.type(screen.getByLabelText('Access key'), 'test-key-not-real');
      await page.reconnect();
      await page.answer(failure);
      await waitFor(() => {
        expect(isConcealed()).toBe(true);
      });
      expect(screen.getByTestId('unconfirmed-notice')).toHaveTextContent('Couldn’t load');

      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await page.answer('good');
      await waitFor(() => {
        expect(isConcealed()).toBe(false);
      });
      expect(screen.getByLabelText('Chat model')).toHaveValue('example-chat-typed');
      expect(screen.getByLabelText('Access key')).toHaveValue('test-key-not-real');
    },
  );

  it('does not disconnect from a window over hidden settings', async () => {
    const page = await open();
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    await page.reconnect();
    await page.answer('broken');
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    });
    // Closed, it leaves the focus on what can take it: the section is hidden.
    await userEvent.setup().keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    });
  });
});
