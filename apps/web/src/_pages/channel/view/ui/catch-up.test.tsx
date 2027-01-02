import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import { applyChannelMessage, applyChannelRead, findChannelUnread } from '@/entities/channel';
import { createQueryClient, getChannelListQueryKey } from '@/shared/api';
import { aiOfferedHandler, aiRequestHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AiPanel } from '@/widgets/ai-panel';
import { dividerStore } from '../model/new-divider';
import { CatchUpButton } from './catch-up-button';
import { ChannelView } from './channel-view';

vi.mock('next/navigation', () => ({
  usePathname: () => '/channel',
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'catch-up';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e81';
const AUTHOR = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e82';
const LIST = getChannelListQueryKey(SLUG, 'WEB');

let posts: { afterSeq?: string }[];

const message = (seq: number) => {
  const n = String(seq).padStart(12, '0');
  return {
    id: `30000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL_ID,
    authorId: AUTHOR,
    clientMsgId: `40000000-0000-7000-8000-${n}`,
    body: `foreign ${String(seq)}`,
    createdAt: new Date(1_700_000_000_000 + seq * 60_000).toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
};

const listed = (lastReadSeq: string, unreadCount: number) =>
  [
    { id: CHANNEL_ID, name: 'general', type: 'PUBLIC', lastReadSeq, unreadCount, mentionCount: 0 },
  ] as unknown as ListChannelsResponse;

beforeEach(() => {
  window.sessionStorage.clear();
  dividerStore.setState({ channelId: undefined, firstUnreadSeq: undefined });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  Element.prototype.scrollIntoView = () => undefined;
  posts = [];
  server.use(
    aiOfferedHandler(),
    ...aiRequestHandlers('catch-up', SLUG),
    http.get('*/api/channels/:channelId/messages', () =>
      HttpResponse.json({ messages: [], hasMore: false }),
    ),
  );
  server.events.removeAllListeners();
  server.events.on('request:start', ({ request }) => {
    if (request.method !== 'POST' || !request.url.endsWith('/ai/requests')) return;
    void request
      .clone()
      .json()
      .then((body) => posts.push(body as (typeof posts)[number]));
  });
});

async function open(
  unread?: ListChannelsResponse,
  { aiAssistant = true, ...channel }: Record<string, unknown> = {},
) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'general',
        description: '',
        type: 'PUBLIC',
        projectKey: 'WEB',
        archivedAt: null,
        canManageChannel: false,
        ...channel,
      }),
    ),
  );
  const queryClient = createQueryClient({ retry: false });
  if (unread) queryClient.setQueryData(LIST, unread);
  renderWithApi(
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <AiPanel workspaceSlug={SLUG} />
      <ChannelView workspaceSlug={SLUG} channelId={CHANNEL_ID} aiAssistant={aiAssistant === true} />
    </VirtuosoMockContext>,
    { queryClient },
  );
  await screen.findByRole('heading', { level: 1 });
  // It comes once the workspace says that AI is offered.
  if (aiAssistant === true && channel.type === undefined) {
    await screen.findByRole('button', { name: 'Catch me up' });
  }
  return queryClient;
}

const catchUpButton = () => screen.getByRole('button', { name: 'Catch me up' });
const positions = () => posts.map(({ afterSeq }) => afterSeq);

describe('"Catch me up" in the channel header (UL-947)', () => {
  it('sends the position the channel was opened with, not the read pointer', async () => {
    // Above 2^53, where a number would lose the last digit.
    const queryClient = await open(listed('9007199254740993', 3));
    act(() => {
      applyChannelRead(queryClient, {
        channelId: CHANNEL_ID,
        lastReadSeq: '9007199254740996',
        unreadCount: 0,
      });
    });
    expect(findChannelUnread(queryClient, CHANNEL_ID)?.lastReadSeq).toBe('9007199254740996');
    await userEvent.click(catchUpButton());
    expect(await screen.findByText(/Запуск перенесли/)).toBeInTheDocument();
    expect(positions()).toEqual(['9007199254740993']);
    expect(findChannelUnread(queryClient, CHANNEL_ID)?.lastReadSeq).toBe('9007199254740996');

    await userEvent.keyboard('{Escape}');
    await waitFor(() => {
      expect(catchUpButton()).toHaveFocus();
    });
  });

  it('never takes the position of another channel', async () => {
    dividerStore.setState({ channelId: AUTHOR, firstUnreadSeq: '8' });
    renderWithApi(
      <>
        <AiPanel workspaceSlug={SLUG} />
        <CatchUpButton workspaceSlug={SLUG} channelId={CHANNEL_ID} openRef={{ current: null }} />
      </>,
    );
    expect(catchUpButton()).toHaveAccessibleDescription('Unread messages not loaded yet');
    await userEvent.click(catchUpButton());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it('counts from the start of a channel that was never read', async () => {
    await open(listed('0', 2));
    await userEvent.click(catchUpButton());
    await screen.findByText(/Запуск перенесли/);
    expect(positions()).toEqual(['0']);
  });

  it('is there from the first paint and says why it cannot be used', async () => {
    const queryClient = await open();
    const button = catchUpButton();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Unread messages not loaded yet');
    await userEvent.click(button);
    expect(button).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    act(() => {
      queryClient.setQueryData(LIST, listed('7', 2));
    });
    await waitFor(() => {
      expect(button).not.toHaveAttribute('aria-disabled');
    });
    expect(catchUpButton()).toBe(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleDescription('Since you last read');
    expect(posts).toEqual([]);
  });

  it('stays off when nothing was unread, also for messages that come meanwhile', async () => {
    const queryClient = await open(listed('7', 0));
    expect(catchUpButton()).toHaveAccessibleDescription('Nothing was unread at opening');
    act(() => {
      applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq: '8' });
    });
    expect(findChannelUnread(queryClient, CHANNEL_ID)?.unreadCount).toBe(1);
    await userEvent.click(catchUpButton());
    expect(catchUpButton()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('works while the feed shows the window at the first unread message', async () => {
    const around: string[] = [];
    server.use(
      http.get('*/api/channels/:channelId/messages', ({ request }) => {
        const { searchParams } = new URL(request.url);
        const aroundSeq = searchParams.get('aroundSeq');
        if (aroundSeq !== null) around.push(aroundSeq);
        const from = aroundSeq === null ? 151 : 1;
        return HttpResponse.json({
          messages: Array.from({ length: 50 }, (_, index) => message(from + index)),
          hasMore: aroundSeq === null,
          hasMoreAfter: aroundSeq !== null,
        });
      }),
    );
    await open(listed('10', 190));
    await waitFor(() => {
      expect(around).toEqual(['11']);
    });
    await userEvent.click(catchUpButton());
    await screen.findByText(/Запуск перенесли/);
    expect(positions()).toEqual(['10']);
  });

  it.each([
    ['a direct message', { type: 'DM', name: '', directMessagePeer: null }],
    ['a group', { type: 'GROUP', name: '', groupParticipants: [] }],
    ['a deployment without the assistant', { aiAssistant: false }],
  ])('is not offered in %s', async (_name, channel) => {
    await open(listed('7', 2), channel);
    expect(screen.queryByRole('button', { name: 'Catch me up' })).not.toBeInTheDocument();
    const more = screen.queryByRole('button', { name: 'More channel actions' });
    if (!more) return;
    await userEvent.click(more);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Catch me up' })).not.toBeInTheDocument();
  });

  it('has only its place while the workspace says that AI is switched off (UL-1029)', async () => {
    server.use(aiOfferedHandler(false));
    const queryClient = await open(listed('7', 2), { aiAssistant: false });
    // Without the deployment's assistant there is not even a place.
    expect(document.querySelector('[data-slot="catch-up-slot"]')).not.toBeInTheDocument();
    cleanup();
    queryClient.clear();

    renderWithApi(<ChannelView workspaceSlug={SLUG} channelId={CHANNEL_ID} aiAssistant />);
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="catch-up-slot"]')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Catch me up' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'More channel actions' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Catch me up' })).not.toBeInTheDocument();
  });

  it.each([
    ['off', true],
    ['on', false],
  ])('keeps the items of an open menu when AI turns %s (UL-1029)', async (_name, atOpen) => {
    const queryClient = await open(listed('7', 2));
    const button = () => screen.queryByRole('button', { name: 'Catch me up' });
    const switchTo = async (aiEnabled: boolean) => {
      server.use(aiOfferedHandler(aiEnabled));
      await act(() => queryClient.refetchQueries({ queryKey: [`/api/workspaces/${SLUG}`] }));
    };
    await switchTo(atOpen);
    const more = screen.getByRole('button', { name: 'More channel actions' });
    await userEvent.click(more);
    const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent);
    const before = items();
    expect(screen.queryAllByRole('menuitem', { name: 'Catch me up' })).toHaveLength(atOpen ? 1 : 0);

    await switchTo(!atOpen);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="catch-up-slot"]') === null).toBe(!atOpen);
    });
    expect(items()).toEqual(before);

    // The next opening follows the switch.
    await userEvent.keyboard('{Escape}');
    expect(button() === null).toBe(atOpen);
    await userEvent.click(more);
    expect(screen.queryAllByRole('menuitem', { name: 'Catch me up' })).toHaveLength(atOpen ? 0 : 1);
  });

  it('is an item of the menu of a narrow header, which gets the focus back', async () => {
    await open(listed('7', 2));
    await userEvent.click(screen.getByRole('button', { name: 'More channel actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Catch me up' }));
    await screen.findByText(/Запуск перенесли/);
    expect(positions()).toEqual(['7']);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'More channel actions' })).toHaveFocus();
    });
  });

  it('keeps the menu open and the focus in it while there is nothing to summarize', async () => {
    await open(listed('7', 0));
    await userEvent.click(screen.getByRole('button', { name: 'More channel actions' }));
    const item = screen.getByRole('menuitem', { name: 'Catch me up' });
    expect(item).toHaveAccessibleDescription('Nothing was unread at opening');
    await userEvent.click(item);
    expect(item).toHaveFocus();
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(posts).toEqual([]);
  });
});
