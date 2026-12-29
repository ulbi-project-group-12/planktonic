import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChannelResponse, MessageResponse } from '@app/contracts';
import { apiFetch } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi, startTestSession, testRefreshOutage } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { closeThread, openThread } from '../model/thread';
import { ChannelView } from './channel-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const post = <T,>(url: string, body: object) =>
  apiFetch<T>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

let slug: string;
let channelId: string;
let rootId: string;
/** Writes the api took: the outage answers 401 before they get here. */
let accepted: { body: string; clientMsgId?: string }[];

beforeEach(async () => {
  startTestSession();
  resetComposerDrafts();
  slug = `outage-${uuidv7().slice(-8)}`;
  await post('/api/workspaces', { name: 'Team', slug });
  await post(`/api/workspaces/${slug}/projects`, { name: 'Web', key: 'WEB' });
  const channel = await post<ChannelResponse>(`/api/workspaces/${slug}/projects/WEB/channels`, {
    name: 'general',
  });
  channelId = channel.id;
  const messages = `/api/channels/${channelId}/messages`;
  const root = await post<MessageResponse>(messages, { clientMsgId: uuidv7(), body: 'Root text' });
  rootId = root.id;
  accepted = [];
  const note = async ({ request }: { request: Request }) => {
    accepted.push((await request.clone().json()) as { body: string });
  };
  server.use(
    http.post(`*${messages}`, note),
    http.patch(`*${messages}/:id`, note),
    // The mock api has no threads.
    http.get(`*${messages}/:rootId/replies`, () =>
      HttpResponse.json({ root, replies: [], hasMore: false }),
    ),
    http.post(`*${messages}/:rootId/replies`, async ({ request }) => {
      const sent = (await request.json()) as { body: string; clientMsgId: string };
      accepted.push(sent);
      const reply = { ...root, ...sent, id: uuidv7(), parentId: rootId, threadSeq: 1 };
      return HttpResponse.json(reply, { status: 201 });
    }),
  );
});

afterEach(() => {
  act(() => {
    closeThread();
  });
});

function open() {
  renderWithApi(
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelView workspaceSlug={slug} channelId={channelId} />
    </VirtuosoMockContext>,
  );
  return userEvent.setup();
}

function startOutage() {
  const outage = testRefreshOutage();
  server.use(...outage.handlers);
  return outage;
}

// These are small integration tests of the whole channel screen: its first feed read competes with
// the other parallel workers, so the one-second query default is machine-dependent here.
const findRootText = () => screen.findByText('Root text', {}, { timeout: 4000 });

it.each(['channel', 'thread'])(
  'keeps a message of the %s and sends it once',
  async (place) => {
    const user = open();
    await findRootText();
    if (place === 'thread') {
      act(() => {
        openThread(channelId, rootId);
      });
    }
    const scope = () =>
      within(
        place === 'thread'
          ? screen.getByRole('complementary', { name: 'Thread' })
          : screen.getByRole('main'),
      );
    const input = await scope().findByRole('combobox');
    await user.type(input, 'Typed in the outage');

    const outage = startOutage();
    await user.click(scope().getByRole('button', { name: 'Send' }));
    const row = async () => (await scope().findByText('Typed in the outage')).closest('article')!;
    await waitFor(async () => {
      expect(await row()).toHaveTextContent(/Not sent/);
    });
    await act(outage.end);
    expect(await row()).toHaveTextContent(/Not sent/);
    expect(accepted).toEqual([]);

    await user.click(await scope().findByRole('button', { name: 'Retry' }));
    await waitFor(async () => {
      expect(await row()).not.toHaveTextContent(/Not sent/);
    });
    expect(accepted).toHaveLength(1);
  },
  10_000,
);

it('keeps an edit of a message open and saves it once', async () => {
  const user = open();
  await user.hover((await findRootText()).closest('article')!);
  await user.click(await screen.findByRole('button', { name: 'Message actions' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  await user.type(await screen.findByRole('textbox', { name: 'Edit message' }), ' edited');

  const outage = startOutage();
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  await act(outage.end);
  expect(screen.getByRole('textbox', { name: 'Edit message' })).toHaveValue('Root text edited');
  expect(accepted).toEqual([]);

  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Root text edited')).toBeInTheDocument();
  expect(accepted).toHaveLength(1);
}, 10_000);
