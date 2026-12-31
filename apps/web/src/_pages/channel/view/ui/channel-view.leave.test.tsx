import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyChannelRemoved } from '@/entities/channel';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi } from '@/shared/lib/testing';
import { composerDraftsStore, resetComposerDrafts } from '../model/composer-drafts';
import { closeThread, openThread } from '../model/thread';
import { ChannelView } from './channel-view';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ME = '00000000-0000-7000-8000-000000000004';
const ROOT = '00000000-0000-7000-8000-00000000000a';
const DRAFT = 'Your unsent draft in this channel will be deleted.';

let isMember = true;

beforeEach(() => {
  resetComposerDrafts();
  replace.mockReset();
  isMember = true;
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  window.history.replaceState(null, '', `/workspaces/team/channels/${CHANNEL}`);
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: ME, name: 'Me', email: 'me@example.com' }),
    ),
    http.get('*/api/workspaces/:slug/members', () =>
      HttpResponse.json([{ userId: ME, name: 'Me', role: 'MEMBER' }]),
    ),
    http.get('*/api/workspaces/:slug/channels/:channelId', () =>
      isMember
        ? HttpResponse.json({
            id: CHANNEL,
            name: 'secret',
            description: '',
            type: 'PRIVATE',
            archivedAt: null,
            canManageChannel: false,
          })
        : HttpResponse.json(
            { statusCode: 404, code: 'channel.not_found', message: 'Channel not found' },
            { status: 404 },
          ),
    ),
    http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
      HttpResponse.json({
        root: {
          channelId: CHANNEL,
          authorId: ME,
          createdAt: '2026-12-10T10:00:00.000Z',
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
          id: ROOT,
          clientMsgId: ROOT,
          seq: '1',
          body: 'root',
        },
        replies: [],
        hasMore: false,
      }),
    ),
  );
});

afterEach(() => {
  act(() => {
    closeThread();
  });
});

async function openChannel() {
  const user = userEvent.setup();
  const view = renderWithApi(<ChannelView workspaceSlug="team" channelId={CHANNEL} />);
  await screen.findByRole('heading', { level: 1, name: 'secret' });
  const ask = async () => {
    await user.click(screen.getByRole('button', { name: 'More channel actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Leave channel' }));
    return await screen.findByRole('dialog');
  };
  return { ...view, user, ask };
}

const composer = () => screen.getByLabelText('Message');
const draft = () => composerDraftsStore.getState().drafts[CHANNEL];

describe('ChannelView: leaving with something unsent (UL-1021)', () => {
  it('names the reply typed in a thread that is closed again', async () => {
    const { user, ask } = await openChannel();
    act(() => {
      openThread(CHANNEL, ROOT);
    });
    const thread = within(screen.getByRole('complementary', { name: 'Thread' }));
    await user.type(await thread.findByLabelText('Message'), 'a reply');
    act(() => {
      closeThread();
    });
    expect(await ask()).toHaveTextContent(DRAFT);
  });

  it('names a file that is still uploading', async () => {
    server.use(http.post('*/api/files/upload-url', holdAnswer(() => HttpResponse.error()).handler));
    const { user, ask } = await openChannel();
    await user.upload(
      screen.getByTestId('composer-file-input'),
      new File(['x'], 'plan.png', { type: 'image/png' }),
    );
    expect(await screen.findByText('plan.png')).toBeInTheDocument();
    expect(await ask()).toHaveTextContent(DRAFT);
  });

  it('deletes the draft and goes when the removal is heard before the answer', async () => {
    const held = holdAnswer(() => new HttpResponse(null, { status: 204 }));
    server.use(http.post('*/api/workspaces/:slug/channels/:channelId/leave', held.handler));
    const { user, ask, queryClient } = await openChannel();
    await user.type(composer(), 'hello');
    const dialog = await ask();
    await user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await held.asked;
    isMember = false;
    await act(() => applyChannelRemoved(queryClient, { channelIds: [CHANNEL] }));
    // The page has closed with the window in it, and nothing is decided yet.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(draft()).toBe('hello');
    held.answer();
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/workspaces/team');
    });
    expect(draft()).toBeUndefined();
  });

  it('keeps the draft of a person who was removed while the question was open', async () => {
    const { user, ask, queryClient } = await openChannel();
    await user.type(composer(), 'hello');
    await ask();
    isMember = false;
    await act(() => applyChannelRemoved(queryClient, { channelIds: [CHANNEL] }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(draft()).toBe('hello');
  });
});
