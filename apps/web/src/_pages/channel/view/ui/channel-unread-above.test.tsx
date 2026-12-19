import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { VirtuosoMockContext } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { findChannelUnread } from '@/entities/channel';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelMessages } from './channel-messages';

const SLUG = 'unread-above';
const KEY = 'WEB';
const FOREIGN_ID = '019a8f00-0000-7000-8000-000000000099';

function message(seq: number, channelId: string) {
  const n = String(seq).padStart(12, '0');
  return {
    id: `30000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId,
    authorId: FOREIGN_ID,
    clientMsgId: `40000000-0000-7000-8000-${n}`,
    body: `foreign ${String(seq)}`,
    createdAt: new Date(1_700_000_000_000 + seq * 60_000).toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

async function postWorkspace() {
  await fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Unread Above', slug: SLUG }),
  });
  // The mock store persists across this file's tests; an existing workspace is fine.
}

async function postProject() {
  await fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Web Project', key: KEY }),
  });
  // The mock store persists across this file's tests; an existing project is fine.
}

async function postChannel(name: string): Promise<{ id: string }> {
  const response = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
  if (!response.ok) throw new Error(`postChannel failed: ${String(response.status)}`);
  return (await response.json()) as { id: string };
}

/** jsdom has no layout: the feed is 300 px tall and only seq 20 intersects it. */
function layOutFeedAtNewest() {
  const original = Element.prototype.getBoundingClientRect;
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    if (this instanceof HTMLElement && this.dataset.virtuosoScroller !== undefined) {
      return DOMRect.fromRect({ x: 0, y: 0, width: 500, height: 300 });
    }
    if (!(this instanceof HTMLElement) || this.dataset.messageSeq === undefined) {
      return original.call(this);
    }
    const top = Number(this.dataset.messageSeq) === 20 ? 100 : -120;
    return DOMRect.fromRect({ x: 0, y: top, width: 500, height: 60 });
  });
}

describe('ChannelMessages unread-above bar', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace();
    await postProject();
  });

  async function serveUnreadChannel() {
    const channel = await postChannel(`unread-${uuidv7()}`);
    const messages = Array.from({ length: 20 }, (_, index) => message(index + 1, channel.id));
    const listResponse = await fetch(
      `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    );
    const channels = (await listResponse.json()) as Record<string, unknown>[];
    const entry = channels.find((item) => item.id === channel.id);
    if (!entry) throw new Error('channel missing from the mock list');
    const aroundRequests: string[] = [];
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
        HttpResponse.json([{ ...entry, lastReadSeq: '0', unreadCount: 20, mentionCount: 0 }]),
      ),
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        const aroundSeq = params.get('aroundSeq');
        if (aroundSeq !== null) aroundRequests.push(aroundSeq);
        if (params.get('afterSeq') !== null || params.get('beforeSeq') !== null) {
          return HttpResponse.json({ messages: [], hasMore: false });
        }
        return HttpResponse.json({ messages, hasMore: false, hasMoreAfter: false });
      }),
    );
    return { channel, aroundRequests };
  }

  const subject = (channelId: string) => (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelMessages workspaceSlug={SLUG} channelId={channelId} channelProjectKey={KEY} />
    </VirtuosoMockContext>
  );

  it('shows how much foreign unread is above the viewport and marks the channel read explicitly', async () => {
    const { channel } = await serveUnreadChannel();
    const marked: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        const body = (await request.json()) as { seq: string };
        marked.push(body.seq);
        return HttpResponse.json({
          channelId: channel.id,
          lastReadSeq: body.seq,
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    const rect = layOutFeedAtNewest();
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id));

      expect(await screen.findByText('19 unread messages above')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Mark all read' }));

      await waitFor(() => {
        expect(marked).toEqual(['20']);
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
      const feed = screen.getByRole('log', { name: 'Channel messages' });
      expect(feed).toHaveFocus();
    } finally {
      rect.mockRestore();
    }
  });

  it('opens the first unread window from Go and puts keyboard focus on that row', async () => {
    const { channel, aroundRequests } = await serveUnreadChannel();
    const rect = layOutFeedAtNewest();
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(subject(channel.id));

      await screen.findByText('19 unread messages above');
      await user.click(screen.getByRole('button', { name: 'Go to first unread' }));

      await waitFor(() => {
        expect(aroundRequests).toContain('1');
      });
      const first = await screen.findByText('foreign 1');
      const row = first.closest('article');
      expect(row).toHaveAttribute('data-message-seq', '1');
      await waitFor(() => {
        expect(row).toHaveFocus();
      });
      // The explicit jump did not mark anything: the channel still has the server's twenty.
      // At the first unread row itself nothing unread lies above the viewport, so the bar hides.
      expect(findChannelUnread(queryClient, channel.id, SLUG)).toMatchObject({
        lastReadSeq: '0',
        unreadCount: 20,
      });
      expect(
        screen.queryByRole('region', { name: 'Unread messages above' }),
      ).not.toBeInTheDocument();
    } finally {
      rect.mockRestore();
    }
  });
});
