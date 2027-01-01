import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import {
  type ListNotificationsResponse,
  NOTIFICATION_NEW_EVENT,
  NOTIFICATION_READ_EVENT,
  type NotificationItem,
} from '@app/contracts';
import { useNotificationEvents } from '@/entities/notification';
import { getNotificationListQueryKey, getSocket } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { NotificationCenter } from './notification-center';

const ID = '00000000-0000-7000-8000-000000000001';
const ROW = '00000000-0000-7000-8000-0000000000a1';
const FAILED = 'Could not load notifications.';
/** Everything in the rows that only a person with access may see. */
const SECRETS = /SECRET|secret/;

function item(type: string, overrides: Partial<NotificationItem>): NotificationItem {
  return {
    id: ROW,
    type,
    entityType: 'MESSAGE',
    entityId: ID,
    payload: {},
    groupKey: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    readAt: null,
    actor: { id: ID, name: 'Ann' },
    message: null,
    task: null,
    pullRequest: null,
    ...overrides,
  };
}

const message = {
  id: ID,
  channelId: ID,
  parentId: null,
  deleted: false,
  channel: { type: 'PRIVATE', name: 'secret', workspaceSlug: 'team' },
} satisfies NotificationItem['message'];
const task = {
  id: ID,
  key: 'SECRET-7',
  title: 'secret',
  projectKey: 'SECRET',
  workspaceSlug: 'team',
};

const ROWS: [string, NotificationItem][] = [
  ['mention', item('mention', { message })],
  [
    'thread_replies',
    item('thread_replies', {
      message,
      payload: {
        channelId: ID,
        rootMessageId: ID,
        count: 2,
        firstReplyId: ID,
        lastReplyId: ID,
        lastThreadSeq: 2,
        authorIds: [ID],
      },
    }),
  ],
  ['task_assigned', item('task_assigned', { entityType: 'TASK', task })],
  ['task_blocked', item('task_blocked', { entityType: 'TASK', task })],
  [
    'task_due_soon',
    item('task_due_soon', {
      entityType: 'TASK',
      task,
      payload: { dueAt: '2026-12-24T14:05:00.000Z' },
    }),
  ],
  [
    'standup_reminder',
    item('standup_reminder', {
      entityType: 'STANDUP_RUN',
      payload: {
        configId: ID,
        runId: ID,
        projectId: ID,
        workspaceSlug: 'team',
        projectKey: 'SECRET',
        localDate: '2026-12-21',
      },
    }),
  ],
  [
    'review_requested',
    item('review_requested', {
      entityType: 'PULL_REQUEST',
      pullRequest: {
        id: ID,
        number: 2,
        title: 'secret',
        repository: 'acme/web',
        url: 'https://github.com/acme/web/pull/2',
      },
    }),
  ],
];
const [[, mention]] = ROWS as [[string, NotificationItem]];

const page = (items: NotificationItem[]): ListNotificationsResponse => ({
  items,
  nextCursor: null,
});

function serve(response: ListNotificationsResponse | 'error') {
  const reads = { count: 0 };
  server.use(
    http.get('*/api/notifications', () => {
      reads.count += 1;
      return response === 'error'
        ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })
        : HttpResponse.json(response);
    }),
  );
  return reads;
}

function App() {
  useNotificationEvents();
  return <NotificationCenter />;
}

/** The app's own listeners, called as the socket calls them. */
function emit(event: string, payload?: unknown) {
  const listeners: ((payload?: unknown) => void)[] = getSocket().listeners(event as 'connect');
  act(() => {
    for (const listener of listeners) listener(payload);
  });
}

const bell = () => screen.getByRole('button', { name: /^Notifications/ });

async function openCenter(items: NotificationItem[]) {
  serve(page(items));
  startTestSession();
  const user = userEvent.setup();
  const view = renderWithApi(<App />);
  emit('connect');
  await user.click(bell());
  await waitFor(() => {
    expect(document.body).toHaveTextContent(SECRETS);
  });
  return { user, ...view };
}

describe('NotificationCenter after a reconnect (UL-1113)', () => {
  it.each(ROWS)(
    'shows nothing of a %s when the reread fails and live events follow',
    async (_type, row) => {
      const { user } = await openCenter([row]);
      serve('error');
      emit('connect');
      expect(await screen.findByText(FAILED)).toBeInTheDocument();

      const fresh = item('something_new', { id: ROW.replace('a1', 'a2') });
      emit(NOTIFICATION_NEW_EVENT, { notification: fresh });
      emit(NOTIFICATION_READ_EVENT, { id: row.id, readAt: '2026-12-21T11:00:00.000Z' });
      // Whatever the events show is on screen by then.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(document.body).not.toHaveTextContent(SECRETS);
      expect(document.body.innerHTML).not.toMatch(/href="[^"]*(team|acme)/);
      expect(screen.getByText(FAILED)).toBeInTheDocument();

      serve(page([fresh]));
      await user.click(screen.getByRole('menuitem', { name: 'Try again' }));
      expect(await screen.findByText('New notification')).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(SECRETS);
    },
  );

  it('keeps the very same rows on screen through a healthy reread', async () => {
    await openCenter([mention]);
    const row = screen.getByRole('menuitem', { name: /^Ann mentioned you in #secret/ });
    act(() => {
      row.focus();
    });
    const held = holdAnswer(() => HttpResponse.json(page([mention])));
    server.use(http.get('*/api/notifications', held.handler));
    const changes: MutationRecord[] = [];
    const watch = new MutationObserver((records) => changes.push(...records));
    watch.observe(screen.getByRole('menu'), { childList: true, subtree: true });

    emit('connect');
    await held.asked;
    expect(row).toBeVisible();
    held.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(row).toBeInTheDocument();
    expect(row).toHaveFocus();
    expect(changes).toEqual([]);
    watch.disconnect();
  });

  it('shows what the reread answers: a row without access has no name and no link', async () => {
    const assigned = item('task_assigned', { entityType: 'TASK', task });
    await openCenter([assigned]);
    serve(page([{ ...assigned, task: null, actor: null }]));
    emit('connect');

    const row = await screen.findByRole('menuitem', { name: /^A task you can no longer see/ });
    expect(row).not.toHaveAttribute('href');
    expect(document.body).not.toHaveTextContent(SECRETS);
  });

  it('closed during the reconnect, opens without the old rows while the list is read', async () => {
    const { user, queryClient } = await openCenter([mention]);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    serve('error');
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(getNotificationListQueryKey())?.status).toBe('error');
    });

    const held = holdAnswer(() => HttpResponse.json(page([mention])));
    server.use(http.get('*/api/notifications', held.handler));
    await user.click(bell());
    await held.asked;
    expect(screen.getByRole('status', { name: 'Loading notifications' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(SECRETS);
    held.answer();
    expect(await screen.findByText('Ann mentioned you in #secret')).toBeInTheDocument();
  });

  it('closed during the reconnect, shows no old row in any frame while the reread is slow', async () => {
    const { user } = await openCenter([mention]);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    const reads = { count: 0 };
    const held = holdAnswer(() => HttpResponse.json(page([mention])));
    server.use(
      http.get('*/api/notifications', () => {
        reads.count += 1;
        return held.handler();
      }),
    );
    emit('connect');
    // A closed center is read again too.
    await held.asked;
    const frames: string[] = [];
    const watch = new MutationObserver(() => frames.push(document.body.innerHTML));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    await user.click(bell());
    expect(screen.getByRole('status', { name: 'Loading notifications' })).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    watch.disconnect();
    expect(frames).not.toHaveLength(0);
    expect(frames.filter((frame) => SECRETS.test(frame))).toEqual([]);

    held.answer();
    expect(await screen.findByText('Ann mentioned you in #secret')).toBeInTheDocument();
    // Opening joined the read that the reconnect had asked for.
    expect(reads.count).toBe(1);
  });

  it('opened again during a reread joins it, but replaces a next page', async () => {
    const { user } = await openCenter([mention]);
    const asked: string[] = [];
    const first = Promise.withResolvers<undefined>();
    const next = Promise.withResolvers<undefined>();
    server.use(
      http.get('*/api/notifications', async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        asked.push(cursor === null ? 'first' : 'next');
        if (cursor !== null) await next.promise;
        else if (asked.length === 1) await first.promise;
        return HttpResponse.json({ items: [mention], nextCursor: mention.id });
      }),
    );
    const reopen = async () => {
      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      });
      await user.click(bell());
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    };

    emit('connect');
    await waitFor(() => {
      expect(asked).toEqual(['first']);
    });
    await reopen();
    expect(asked).toEqual(['first']);

    first.resolve(undefined);
    await user.click(await screen.findByRole('menuitem', { name: 'Show older' }));
    await waitFor(() => {
      expect(asked).toEqual(['first', 'next']);
    });
    await reopen();
    expect(asked).toEqual(['first', 'next', 'first']);
    next.resolve(undefined);
  });

  it('brings no old row back with "Read all" when a read failed before the socket is back', async () => {
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: 1 })),
      http.patch('*/api/notifications/read-all', () =>
        HttpResponse.json({ upTo: '2026-12-31T10:00:00.000Z', updated: 1 }),
      ),
    );
    const { user, queryClient } = await openCenter([mention]);
    emit('disconnect', 'transport close');
    serve('error');
    await act(() => queryClient.refetchQueries({ queryKey: getNotificationListQueryKey() }));
    expect(await screen.findByText(FAILED)).toBeInTheDocument();

    const held = holdAnswer(() => HttpResponse.json(page([])));
    server.use(http.get('*/api/notifications', held.handler));
    await user.click(screen.getByRole('menuitem', { name: 'Read all' }));
    await held.asked;
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(document.body).not.toHaveTextContent(SECRETS);
    held.answer();
    expect(await screen.findByText(/No notifications yet/)).toBeInTheDocument();
  });

  it('keeps the number on the bell when the list cannot be read', async () => {
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: 4 })),
    );
    await openCenter([mention]);
    serve('error');
    emit('connect');
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
  });

  it('asks for the list once per reconnect, and for nothing after a sign-out', async () => {
    const { queryClient, unmount } = await openCenter([mention]);
    const reads = serve('error');
    emit('connect');
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(reads.count).toBe(1);

    emit('connect');
    await waitFor(() => {
      expect(reads.count).toBe(2);
    });
    // As the session gate does: the page goes, and the cache with it.
    unmount();
    await leaveFromAnotherTab({ queryClient });
    emit('connect');
    emit(NOTIFICATION_NEW_EVENT, { notification: mention });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(reads.count).toBe(2);
    expect(queryClient.getQueryData(getNotificationListQueryKey())).toBeUndefined();
  });
});
