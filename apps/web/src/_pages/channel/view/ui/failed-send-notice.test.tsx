import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rateLimited } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { useChannelGetById } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { ChannelMessages } from './channel-messages';
import { MessageComposer } from './message-composer';
import { ThreadPanel } from './thread-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';

const root = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-000000000004',
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'root',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

/** Refuses every send; `keys` are the `clientMsgId`s of the requests. */
function refuseSends(url: string, waits: number[]) {
  const keys: string[] = [];
  server.use(
    http.post(url, async ({ request }) => {
      keys.push(((await request.json()) as { clientMsgId: string }).clientMsgId);
      return rateLimited(waits[keys.length - 1] ?? waits.at(-1)!);
    }),
  );
  return keys;
}

/** The feed shows nothing of a channel whose own read has not confirmed it (UL-1120). */
function Feed() {
  useChannelGetById('team', CHANNEL);
  return (
    <VirtuosoMockContext value={{ viewportHeight: 600, itemHeight: 60 }}>
      <ChannelMessages workspaceSlug="team" channelId={CHANNEL} />
      <MessageComposer channelId={CHANNEL} channelName="general" isArchived={false} />
    </VirtuosoMockContext>
  );
}
const feed = <Feed />;

const thread = (
  <ThreadPanel
    workspaceSlug="team"
    channelId={CHANNEL}
    rootId={ROOT}
    isArchived={false}
    canModerate={false}
  />
);

beforeEach(() => {
  resetComposerDrafts();
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  server.use(
    http.get('*/api/workspaces/team/channels/:channelId', () =>
      HttpResponse.json({
        id: CHANNEL,
        name: 'general',
        description: '',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: false,
      }),
    ),
    http.get('*/api/channels/:channelId/messages', () =>
      HttpResponse.json({ messages: [], hasMore: false }),
    ),
    http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
      HttpResponse.json({ root, replies: [], hasMore: false }),
    ),
  );
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const status = () => screen.getByRole('status', { name: 'Send status' });

const rowOf = (text: string) => within(screen.getByText(text).closest('article')!);

describe.each([
  ['the channel feed', feed, '*/api/channels/:channelId/messages'],
  ['a thread', thread, '*/api/channels/:channelId/messages/:rootId/replies'],
])('a send refused by a rate limit, in %s (UL-419)', (_name, screenOf, url) => {
  async function send(text: string) {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    await user.type(await screen.findByRole('combobox', { name: 'Message' }), text);
    await user.keyboard('{Enter}');
    await screen.findByText(/^Retry in \d+ s$/);
    return user;
  }

  it('counts the seconds down with Retry off, then turns it on and keeps the key', async () => {
    const keys = refuseSends(url, [3_000]);
    renderWithApi(screenOf);
    const user = await send('hello');

    const row = rowOf('hello');
    expect(row.getByText(/^Not sent/)).toHaveTextContent('Not sent: you are sending too fast');
    const retry = await row.findByRole('button', { name: 'Retry' });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAccessibleDescription(/Retry in 3 s/);
    for (const seconds of [3, 2, 1]) {
      expect(row.getByText(`Retry in ${String(seconds)} s`)).toHaveAttribute('aria-live', 'off');
      expect(retry).toBeDisabled();
      await pass(1_000);
    }
    await waitFor(() => {
      expect(retry).toBeEnabled();
    });
    expect(row.queryByText(/^Retry in/)).not.toBeInTheDocument();
    // Nothing went out by itself.
    expect(keys).toHaveLength(1);

    await user.click(retry);
    await waitFor(() => {
      expect(keys).toHaveLength(2);
    });
    expect(keys[1]).toBe(keys[0]);
  });

  it('tells a screen reader the starting number once, and once that the wait is over', async () => {
    refuseSends(url, [3_000]);
    renderWithApi(screenOf);
    await send('hello');

    const said = 'Message not sent: you are sending too fast. Retry in 3 s.';
    expect(status()).toHaveTextContent(said);
    const line = status().firstChild;
    await pass(1_000);
    // The same words in the same node: nothing is read again.
    expect(status()).toHaveTextContent(said);
    expect(status().firstChild).toBe(line);
    await pass(2_000);
    await waitFor(() => {
      expect(status()).toHaveTextContent('You can retry now');
    });
  });

  it('reads out only the first refusal of a burst, and waits for the last to end', async () => {
    const waits = [3_000, 6_000];
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let asked = 0;
    server.use(
      http.post(url, async () => {
        const wait = waits[asked++]!;
        await held;
        return rateLimited(wait);
      }),
    );
    renderWithApi(screenOf);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    const input = await screen.findByRole('combobox', { name: 'Message' });
    await user.type(input, 'first{Enter}');
    await user.type(input, 'second{Enter}');
    await waitFor(() => {
      expect(asked).toBe(2);
    });
    answer();
    await screen.findByText('Retry in 6 s');

    expect(status()).toHaveTextContent('Retry in 3 s.');
    await pass(3_500);
    expect(rowOf('first').getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(rowOf('second').getByRole('button', { name: 'Retry' })).toBeDisabled();
    expect(status()).not.toHaveTextContent('You can retry now');
    await pass(3_000);
    await waitFor(() => {
      expect(status()).toHaveTextContent('You can retry now');
    });
  });
});
