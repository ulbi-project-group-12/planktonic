import { act, fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT } from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import { projectKeys } from '@/entities/project';
import { type AppSocket, createQueryClient, getChannelGetByIdQueryKey } from '@/shared/api';
import { aiOfferedHandler, aiTaskDraftsHandlers, aiTaskDraftsMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { openThread } from '../model/thread';
import { ChannelView } from './channel-view';

/** The "Suggest tasks" window over a channel page that is refused, fails or does not answer. */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const refusal = (status: number) =>
  HttpResponse.json({ statusCode: status, message: 'no' }, { status });

const notices = () => screen.queryAllByText('Task suggestions closed');

/** How the api answers the read of the channel page. */
const answers = {
  '404 in 0.2 s': async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return refusal(404);
  },
  '404 in 5 s': async () => {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    return refusal(404);
  },
  '403': () => refusal(403),
  '404': () => refusal(404),
  '503': () => refusal(503),
  'no answer': () => new Promise<never>(() => undefined),
  'still readable': () => undefined,
};

let stop: () => void = () => undefined;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  startTestSession();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

/** The page with the thread open and one typed title in the window. */
async function openWindow() {
  let respond: () => Response | Promise<Response> | undefined = () => undefined;
  let respondThread = respond;
  let respondFeed = respond;
  const channel = {
    id: CHANNEL,
    name: 'general',
    description: '',
    type: 'PRIVATE',
    projectKey: 'WEB',
    archivedAt: null,
    canManageChannel: false,
  };
  const root = {
    id: ROOT,
    seq: '1',
    channelId: CHANNEL,
    authorId: ROOT,
    clientMsgId: ROOT,
    body: 'root',
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
  const projects = [{ id: 'p1', key: 'WEB', name: 'W', description: '', canCreateChannel: true }];
  server.use(
    aiOfferedHandler(),
    ...aiTaskDraftsHandlers(aiTaskDraftsMock(null).slice(0, 1)),
    http.get('*/api/workspaces/team/projects/WEB/assignees', () => HttpResponse.json([])),
    http.get('*/api/workspaces/team/projects', () => HttpResponse.json(projects)),
    http.get(
      `*/api/channels/${CHANNEL}/messages/${ROOT}/replies`,
      async () =>
        (await respondThread()) ?? HttpResponse.json({ root, replies: [], hasMore: false }),
    ),
    http.get(
      `*/api/channels/${CHANNEL}/messages`,
      async () => (await respondFeed()) ?? HttpResponse.json({ messages: [], hasMore: false }),
    ),
    http.get(
      `*/api/workspaces/team/channels/${CHANNEL}`,
      async () => (await respond()) ?? HttpResponse.json(channel),
    ),
  );
  const queryClient = createQueryClient({ retry: true });
  const listeners = new Map<string, (payload: unknown) => void>();
  stop = subscribeToChannelAccess(queryClient, {
    connected: true,
    on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
    off: () => undefined,
  } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>);
  renderWithApi(
    <>
      <ChannelView workspaceSlug="team" channelId={CHANNEL} aiAssistant />
      <Toaster />
    </>,
    { queryClient },
  );
  act(() => {
    queryClient.setQueryData(projectKeys.list('team'), projects);
  });
  await screen.findByRole('heading', { level: 1 });
  act(() => {
    openThread(CHANNEL, ROOT);
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Suggest tasks' }));
  const title = await screen.findByLabelText('Title', undefined, { timeout: 4000 });
  fireEvent.change(title, { target: { value: 'My own words' } });
  return {
    answerWith: (how: keyof typeof answers) => {
      respond = answers[how];
    },
    /** The messages are answered with `feed`, the channel and the thread with `others`. */
    readAll: (feed: keyof typeof answers, others: keyof typeof answers) => {
      respondFeed = answers[feed];
      respond = answers[others];
      respondThread = answers[others];
      act(() => {
        void queryClient.invalidateQueries();
      });
    },
    remove: () => {
      act(() => listeners.get(CHANNEL_REMOVED_EVENT)?.({ channelIds: [CHANNEL] }));
    },
    readChannel: () => {
      act(() => {
        void queryClient.invalidateQueries({
          queryKey: getChannelGetByIdQueryKey('team', CHANNEL),
        });
      });
    },
  };
}

it.each(['404 in 0.2 s', '404 in 5 s', '503', 'no answer', 'still readable'] as const)(
  'closes at once after channel:removed, whatever the page is answered: %s',
  async (how) => {
    const page = await openWindow();
    page.answerWith(how);
    page.remove();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    // Nor does it come back, or say so again, as the page gets its answer.
    await advance(8000);
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
  },
);

it.each(['403', '404'] as const)(
  'offers the typed text when the page is refused without an event: %s',
  async (how) => {
    const page = await openWindow();
    page.answerWith(how);
    page.readChannel();
    await advance(200);
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
  },
);

it.each(['503', 'no answer', 'still readable'] as const)(
  'stays when nothing says that access is lost: %s',
  async (how) => {
    const page = await openWindow();
    page.answerWith(how);
    page.readChannel();
    await advance(100_000);
    expect(within(screen.getByRole('dialog')).getByLabelText('Title')).toHaveValue('My own words');
    expect(notices()).toHaveLength(0);
  },
);

it.each([
  ['404', 'no answer'],
  ['403', 'no answer'],
  ['404', '503'],
  ['403', 'still readable'],
] as const)(
  'closes when the messages of the channel are refused: %s, the channel and the thread: %s',
  async (feed, others) => {
    const page = await openWindow();
    page.readAll(feed, others);
    await advance(1000);
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
    await advance(20_000);
    expect(notices()).toHaveLength(1);
  },
);

it.each(['503', 'no answer'] as const)(
  'stays when the messages of the channel are not refused: %s',
  async (feed) => {
    const page = await openWindow();
    page.readAll(feed, 'still readable');
    await advance(20_000);
    expect(within(screen.getByRole('dialog')).getByLabelText('Title')).toHaveValue('My own words');
    expect(notices()).toHaveLength(0);
  },
);

describe('Escape after the window has gone', () => {
  const escape = async (target: Element) => {
    fireEvent.keyDown(target, { key: 'Escape' });
    await advance(500);
  };
  const thread = () => screen.queryByRole('complementary', { name: 'Thread' });

  it('leaves the typed text when it was meant for the window', async () => {
    const page = await openWindow();
    screen.getByLabelText('Title').focus();
    page.remove();
    await escape(document.activeElement ?? document.body);
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
  });

  it('leaves the typed text on the thread panel, which it closes as always', async () => {
    const page = await openWindow();
    page.remove();
    await advance(500);
    expect(thread()).toHaveFocus();
    await escape(thread()!);
    expect(thread()).not.toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
  });

  it('leaves the typed text and the thread in a field', async () => {
    const page = await openWindow();
    page.remove();
    await advance(500);
    const field = within(thread()!).getByRole('combobox', { name: 'Message' });
    field.focus();
    await escape(field);
    expect(thread()).toBeInTheDocument();
    expect(notices()).toHaveLength(1);
  });

  it('closes the notice when the focus is in it', async () => {
    const page = await openWindow();
    page.remove();
    await advance(500);
    const button = screen.getByRole('button', { name: 'Copy my text' });
    button.focus();
    await escape(button);
    expect(notices()).toHaveLength(0);
  });
});
