import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_REMOVED_EVENT,
  type ListNotificationsResponse,
  type NotificationItem,
  PROJECT_REMOVED_EVENT,
} from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import { applyNotificationNew, applyNotificationRead } from '@/entities/notification';
import { type AppSocket, getNotificationListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { NotificationCenter } from './notification-center';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000002';
const ANN = '00000000-0000-7000-8000-000000000003';

function mention(id: string, overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: MESSAGE,
    payload: {
      channelId: CHANNEL,
      messageId: MESSAGE,
      parentId: null,
      authorId: ANN,
      kind: 'USER',
    },
    groupKey: null,
    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    readAt: null,
    actor: { id: ANN, name: 'Ann' },
    message: {
      id: MESSAGE,
      channelId: CHANNEL,
      parentId: null,
      deleted: false,
      channel: { type: 'PUBLIC', name: 'general', workspaceSlug: 'team' },
    },
    task: null,
    pullRequest: null,
    ...overrides,
  };
}

/** What the server leaves of a row whose channel the reader cannot read (UL-884). */
const HIDDEN = {
  entityId: '',
  payload: {},
  groupKey: null,
  actor: null,
  message: null,
} satisfies Partial<NotificationItem>;

function serve(response: ListNotificationsResponse | 'error') {
  server.use(
    http.get('*/api/notifications', () =>
      response === 'error'
        ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })
        : HttpResponse.json(response),
    ),
  );
}

async function openCenter() {
  const user = userEvent.setup();
  renderWithApi(<NotificationCenter />);
  await user.click(screen.getByRole('button', { name: 'Notifications' }));
  return user;
}

type AccessListener = (payload?: unknown) => void;

/** The app's access listener over a socket the test fires by hand. */
function accessEvents(queryClient: QueryClient) {
  const listeners = new Map<string, Set<AccessListener>>();
  const socket = {
    on(event: string, listener: AccessListener) {
      listeners.set(event, (listeners.get(event) ?? new Set<AccessListener>()).add(listener));
    },
    off(event: string, listener: AccessListener) {
      listeners.get(event)?.delete(listener);
    },
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  const stop = subscribeToChannelAccess(queryClient, socket);
  return {
    stop,
    emit(event: string, payload: unknown) {
      act(() => {
        for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
      });
    },
  };
}

describe('NotificationCenter (UL-341)', () => {
  it('names the bell in a tooltip (UL-755)', async () => {
    serve({ items: [], nextCursor: null });
    const user = userEvent.setup();
    renderWithApi(<NotificationCenter />);

    await user.tab();

    expect(screen.getByRole('button', { name: 'Notifications' })).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Notifications');
  });

  it('leaves no tooltip up when the closing center hands focus back (UL-755)', async () => {
    serve({ items: [], nextCursor: null });
    const user = await openCenter();
    expect(screen.getByRole('menu')).toBeInTheDocument();

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Notifications' })).toHaveFocus();
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('shows the tooltip on Tab after a right click outside closed the center (UL-755)', async () => {
    serve({ items: [], nextCursor: null });
    // The open menu takes pointer events away from the page: the click outside still happens.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderWithApi(<NotificationCenter />);
    const bell = screen.getByRole('button', { name: 'Notifications' });

    await user.click(bell);
    await user.pointer({ keys: '[MouseRight]', target: document.body });
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    expect(bell).not.toHaveFocus();
    await user.tab();

    expect(bell).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Notifications');
  });

  it('says in the tooltip what the bell is called when something is unread (UL-755)', async () => {
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: 3 })),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationCenter />);
    const bell = await screen.findByRole('button', { name: /3 unread/ });

    await user.tab();

    expect(bell).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      bell.getAttribute('aria-label') ?? '',
    );
  });

  it('lists a mention with its text, time and a link to the message', async () => {
    serve({ items: [mention('00000000-0000-7000-8000-00000000000a')], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', { name: /^Ann mentioned you in #general/ });
    expect(row).toHaveAttribute('href', `/workspaces/team/channels/${CHANNEL}?message=${MESSAGE}`);
    expect(screen.getByText('5 minutes ago')).toBeInTheDocument();
  });

  const REPLY = '00000000-0000-7000-8000-0000000000f1';
  const digest = (id: string, overrides: Partial<NotificationItem> = {}) =>
    mention(id, {
      type: 'thread_replies',
      actor: null,
      payload: {
        channelId: CHANNEL,
        rootMessageId: MESSAGE,
        count: 3,
        firstReplyId: REPLY,
        lastReplyId: REPLY,
        lastThreadSeq: 3,
        authorIds: [ANN],
      },
      ...overrides,
    });

  it('lists a thread digest with its count and a link to the first new reply (UL-347)', async () => {
    serve({ items: [digest('00000000-0000-7000-8000-00000000000f')], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', {
      name: /^3 new replies in a thread in #general/,
    });
    expect(row).toHaveAttribute(
      'href',
      `/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${MESSAGE}`,
    );
  });

  it('gives a digest of a hidden channel, or an unreadable one, no link', async () => {
    serve({
      items: [
        digest('00000000-0000-7000-8000-00000000000f', HIDDEN),
        digest('00000000-0000-7000-8000-00000000001f', { payload: { count: 'many' } }),
      ],
      nextCursor: null,
    });
    await openCenter();

    expect(
      await screen.findByRole('menuitem', { name: /^New replies in a thread in a channel you/ }),
    ).not.toHaveAttribute('href');
    expect(screen.getByRole('menuitem', { name: /^New notification/ })).not.toHaveAttribute('href');
  });

  const reminder = (id: string, payload: Record<string, unknown>) =>
    mention(id, {
      type: 'standup_reminder',
      entityType: 'STANDUP_RUN',
      entityId: typeof payload.runId === 'string' ? payload.runId : ANN,
      payload,
      actor: null,
      message: null,
    });

  it('lists a standup reminder with a link to its day', async () => {
    serve({
      items: [
        reminder('00000000-0000-7000-8000-00000000000d', {
          configId: ANN,
          runId: ANN,
          projectId: ANN,
          localDate: '2026-12-10',
          workspaceSlug: 'team',
          projectKey: 'WEB',
        }),
      ],
      nextCursor: null,
    });
    await openCenter();

    const row = await screen.findByRole('menuitem', {
      name: /^Time to fill in the standup: WEB, Thu, December 10, 2026/,
    });
    expect(row).toHaveAttribute('href', '/workspaces/team/projects/WEB/standups/2026-12-10');
  });

  it.each([
    ['en', 'A standup of a project you can no longer see'],
    ['ru', 'Стендап проекта, который вам больше не виден'],
  ] as const)(
    'says (%s) that a hidden reminder is of a closed project, with no link (UL-1068)',
    async (locale, text) => {
      serve({
        items: [{ ...reminder('00000000-0000-7000-8000-00000000000d', {}), entityId: '' }],
        nextCursor: null,
      });
      const user = userEvent.setup();
      renderWithApi(<NotificationCenter />, { locale });
      await user.click(screen.getByRole('button', { name: /^(Notifications|Уведомления)/ }));

      const row = await screen.findByRole('menuitem', { name: new RegExp(`^${text}`) });
      expect(row).not.toHaveAttribute('href');
    },
  );

  it('shows a reminder with an unreadable payload as a plain row with no link', async () => {
    serve({
      items: [reminder('00000000-0000-7000-8000-00000000000e', { localDate: 'tomorrow' })],
      nextCursor: null,
    });
    await openCenter();

    const row = await screen.findByRole('menuitem', { name: /^New notification/ });
    expect(row).not.toHaveAttribute('href');
  });

  const TASK = '00000000-0000-7000-8000-0000000000e1';
  // The test provider's zone is UTC.
  const DUE_AT = '2026-12-24T14:05:00.000Z';
  const taskItem = (type: string, overrides: Partial<NotificationItem> = {}) =>
    mention('00000000-0000-7000-8000-0000000000e0', {
      type,
      entityType: 'TASK',
      entityId: TASK,
      payload: type === 'task_due_soon' ? { dueAt: DUE_AT } : {},
      actor: type === 'task_due_soon' ? null : { id: ANN, name: 'Ann' },
      message: null,
      task: {
        id: TASK,
        key: 'WEB-7',
        title: 'Fix {login}',
        projectKey: 'WEB',
        workspaceSlug: 'team',
      },
      ...overrides,
    });

  it.each([
    ['task_assigned', 'en', 'Ann assigned you WEB-7: Fix {login}', 'lucide-user-check'],
    ['task_blocked', 'en', 'Ann blocked WEB-7: Fix {login}', 'lucide-octagon-alert'],
    [
      'task_due_soon',
      'en',
      /^WEB-7 is due .*24.*2:05\sPM: Fix \{login\}$/,
      'lucide-calendar-clock',
    ],
    ['task_assigned', 'ru', 'Ann: вам назначена задача WEB-7 «Fix {login}»', 'lucide-user-check'],
    ['task_blocked', 'ru', /^Ann: заблокирована ваша задача WEB-7/, 'lucide-octagon-alert'],
    ['task_due_soon', 'ru', /^Срок задачи WEB-7 .* — 24.*14:05$/, 'lucide-calendar-clock'],
  ] as const)(
    'lists %s (%s) with its own text, icon and a link to the task (UL-345)',
    async (type, locale, text, icon) => {
      serve({ items: [taskItem(type)], nextCursor: null });
      const user = userEvent.setup();
      renderWithApi(<NotificationCenter />, { locale });
      await user.click(screen.getByRole('button', { name: /^(Notifications|Уведомления)/ }));

      const row = (await screen.findByText(text)).closest('a');
      expect(row).toHaveAttribute('href', '/workspaces/team/projects/WEB/tasks/WEB-7');
      expect(row?.querySelector('svg')).toHaveClass(icon);
    },
  );

  it.each(['task_assigned', 'task_blocked', 'task_due_soon'])(
    'shows a %s of a hidden task without a link (UL-345)',
    async (type) => {
      serve({
        items: [taskItem(type, { task: null, actor: null, payload: {} })],
        nextCursor: null,
      });
      await openCenter();

      const row = await screen.findByRole('menuitem', { name: /^A task you can no longer see/ });
      expect(row).not.toHaveAttribute('href');
    },
  );

  const PR_URL = 'https://github.com/acme/web/pull/1346';
  const reviewItem = (overrides: Partial<NotificationItem> = {}) =>
    mention('00000000-0000-7000-8000-0000000000e1', {
      type: 'review_requested',
      entityType: 'PULL_REQUEST',
      entityId: TASK,
      payload: {},
      message: null,
      pullRequest: {
        id: TASK,
        number: 1346,
        title: 'Fix {login}',
        repository: 'acme/web',
        url: PR_URL,
      },
      ...overrides,
    });
  const HIDDEN_REVIEW = { entityId: '', actor: null, pullRequest: null };

  it.each([
    [
      'en',
      {},
      'Ann asked for your review of acme/web#1346: Fix {login}',
      'opens GitHub in a new tab',
    ],
    [
      'en',
      { actor: null },
      'You were asked for a review of acme/web#1346: Fix {login}',
      'opens GitHub in a new tab',
    ],
    [
      'ru',
      {},
      'Ann: нужно ваше ревью acme/web#1346 «Fix {login}»',
      'откроется GitHub в новой вкладке',
    ],
    [
      'ru',
      { actor: null },
      'Вас просят о ревью acme/web#1346 «Fix {login}»',
      'откроется GitHub в новой вкладке',
    ],
  ] as const)(
    'lists a review request (%s, %o) with a link that says it opens GitHub (UL-346)',
    async (locale, overrides, text, opens) => {
      serve({ items: [reviewItem(overrides)], nextCursor: null });
      const user = userEvent.setup();
      renderWithApi(<NotificationCenter />, { locale });
      await user.click(screen.getByRole('button', { name: /^(Notifications|Уведомления)/ }));

      const row = (await screen.findByText(text)).closest('a');
      expect(row).toHaveAttribute('href', PR_URL);
      expect(row).toHaveAttribute('target', '_blank');
      expect(row).toHaveAttribute('rel', 'noopener noreferrer');
      expect(row).toHaveAccessibleName(expect.stringContaining(opens) as string);
      expect(row?.querySelector('svg')).toHaveClass('lucide-git-pull-request');
      // The button beside it reads the row and opens nothing.
      const read = screen.getByRole('menuitem', { name: /^(Mark read|Отметить прочитанным)/ });
      expect(read).toHaveAccessibleName(expect.stringContaining(text) as string);
      expect(read).not.toHaveAccessibleName(expect.stringContaining(opens) as string);
    },
  );

  it.each([
    ['the reader no longer sees', HIDDEN_REVIEW],
    ['of an older api, without the field', { pullRequest: undefined as unknown as null }],
  ])('shows a review request %s without a link (UL-346)', async (_state, overrides) => {
    serve({ items: [reviewItem(overrides)], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', {
      name: /^A pull request you can no longer see/,
    });
    expect(row).not.toHaveAttribute('href');
    expect(row).not.toHaveAccessibleName(/GitHub/);
  });

  it('opens no other site, whatever the address says (UL-346)', async () => {
    const pullRequest = { ...reviewItem().pullRequest!, url: 'https://example.org/pull/1346' };
    serve({ items: [reviewItem({ pullRequest })], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', { name: /^Ann asked for your review/ });
    expect(row).not.toHaveAttribute('href');
  });

  it('keeps a link inside the app in this tab (UL-346)', async () => {
    serve({ items: [taskItem('task_assigned')], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', { name: /^Ann assigned you/ });
    expect(row).not.toHaveAttribute('target');
    expect(row).not.toHaveAccessibleName(/GitHub/);
  });

  async function expectAccessLossHidesRow({
    event,
    payload,
    visible,
    hidden,
    visibleText,
    hiddenText,
  }: {
    event: string;
    payload: unknown;
    visible: NotificationItem;
    hidden: NotificationItem;
    visibleText: string;
    hiddenText: string;
  }) {
    let reads = 0;
    server.use(
      http.get('*/api/notifications', () => {
        reads += 1;
        return HttpResponse.json({
          items: [reads === 1 ? visible : hidden],
          nextCursor: null,
        });
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText(visibleText)).toBeInTheDocument();
    const readsBefore = reads;
    const access = accessEvents(queryClient);
    try {
      access.emit(event, payload);

      expect(await screen.findByText(hiddenText)).toBeInTheDocument();
      expect(screen.queryByText(visibleText)).not.toBeInTheDocument();
      expect(reads).toBeGreaterThan(readsBefore);
    } finally {
      access.stop();
    }
  }

  it('rereads the open list when the person loses a channel (UL-1043)', async () => {
    const visible = mention('00000000-0000-7000-8000-000000000109');
    await expectAccessLossHidesRow({
      event: CHANNEL_REMOVED_EVENT,
      payload: { channelIds: [CHANNEL] },
      visible,
      hidden: { ...visible, ...HIDDEN },
      visibleText: 'Ann mentioned you in #general',
      hiddenText: 'Someone mentioned you in a channel you can no longer see',
    });
  });

  it('rereads the open list when the person loses a project (UL-1043)', async () => {
    const visible = taskItem('task_assigned', {
      id: '00000000-0000-7000-8000-00000000010a',
    });
    await expectAccessLossHidesRow({
      event: PROJECT_REMOVED_EVENT,
      payload: { workspaceSlug: 'team', projectKey: 'WEB', removedAt: '2026-12-28T10:00:00.000Z' },
      visible,
      hidden: { ...visible, actor: null, payload: {}, task: null },
      visibleText: 'Ann assigned you WEB-7: Fix {login}',
      hiddenText: 'A task you can no longer see',
    });
  });

  it.each([
    [
      'a channel',
      CHANNEL_REMOVED_EVENT,
      { channelIds: [CHANNEL] },
      mention('00000000-0000-7000-8000-00000000010b'),
      'Ann mentioned you in #general',
    ],
    [
      'a project',
      PROJECT_REMOVED_EVENT,
      { workspaceSlug: 'team', projectKey: 'WEB', removedAt: '2026-12-28T10:00:00.000Z' },
      taskItem('task_assigned', { id: '00000000-0000-7000-8000-00000000010c' }),
      'Ann assigned you WEB-7: Fix {login}',
    ],
    [
      'a pull request by a channel',
      CHANNEL_REMOVED_EVENT,
      { channelIds: [CHANNEL] },
      reviewItem(),
      'Ann asked for your review of acme/web#1346: Fix {login}',
    ],
    [
      'a pull request by a project',
      PROJECT_REMOVED_EVENT,
      { workspaceSlug: 'team', projectKey: 'WEB', removedAt: '2026-12-28T10:00:00.000Z' },
      reviewItem(),
      'Ann asked for your review of acme/web#1346: Fix {login}',
    ],
  ])(
    'keeps the names of %s hidden when the reread fails and a read event follows (UL-1043)',
    async (_case, event, payload, visible, visibleText) => {
      serve({ items: [visible], nextCursor: null });
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(<NotificationCenter />);
      await user.click(screen.getByRole('button', { name: 'Notifications' }));
      expect(await screen.findByText(visibleText)).toBeInTheDocument();
      const access = accessEvents(queryClient);
      try {
        serve('error');
        access.emit(event, payload);
        expect(await screen.findByText('Could not load notifications.')).toBeInTheDocument();

        act(() => {
          applyNotificationRead(queryClient, { id: visible.id, readAt: new Date().toISOString() });
        });

        expect(await screen.findByText(/you can no longer see/)).toBeInTheDocument();
        expect(screen.queryByText(visibleText)).not.toBeInTheDocument();
      } finally {
        access.stop();
      }
    },
  );

  it('opens without the names of a lost pull request while the reread is slow (UL-346)', async () => {
    serve({ items: [reviewItem()], nextCursor: null });
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText(/^Ann asked for your review/)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    const access = accessEvents(queryClient);
    try {
      const held = holdAnswer(() => HttpResponse.json({ items: [], nextCursor: null }));
      server.use(http.get('*/api/notifications', held.handler));
      access.emit(PROJECT_REMOVED_EVENT, {
        workspaceSlug: 'team',
        projectKey: 'WEB',
        removedAt: '2026-12-28T10:00:00.000Z',
      });
      await held.asked;
      await user.click(screen.getByRole('button', { name: 'Notifications' }));

      const row = await screen.findByRole('menuitem', {
        name: /^A pull request you can no longer see/,
      });
      expect(row).not.toHaveAttribute('href');
      expect(document.body).not.toHaveTextContent(/acme|1346/);
      held.answer();
    } finally {
      access.stop();
    }
  });

  it('reads the older page after a reread that is still running (UL-1043)', async () => {
    const visible = mention('00000000-0000-7000-8000-00000000010d');
    const hidden = { ...visible, ...HIDDEN };
    // A row only the reread knows: the one hidden in place already looks as the server sends it.
    const arrived = taskItem('task_assigned');
    const older = mention('00000000-0000-7000-8000-00000000010a', {
      actor: { id: ANN, name: 'Olga' },
    });
    const reread = Promise.withResolvers<undefined>();
    let first = true;
    server.use(
      http.get('*/api/notifications', async ({ request }) => {
        if (new URL(request.url).searchParams.has('cursor')) {
          return HttpResponse.json({ items: [older], nextCursor: null });
        }
        if (!first) await reread.promise;
        const items = first ? [visible] : [arrived, hidden];
        first = false;
        return HttpResponse.json({ items, nextCursor: visible.id });
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('Ann mentioned you in #general')).toBeInTheDocument();
    const access = accessEvents(queryClient);
    try {
      access.emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
      await user.click(screen.getByRole('menuitem', { name: 'Show older' }));
      reread.resolve(undefined);

      expect(await screen.findByText('Olga mentioned you in #general')).toBeInTheDocument();
      expect(screen.getByText('Ann assigned you WEB-7: Fix {login}')).toBeInTheDocument();
      expect(
        screen.getByText('Someone mentioned you in a channel you can no longer see'),
      ).toBeInTheDocument();
    } finally {
      access.stop();
    }
  });

  /** An open center with an older page to load, its reread held until `answer` is called. */
  async function pressDuringReread() {
    const newer = mention('00000000-0000-7000-8000-00000000010e');
    const older = mention('00000000-0000-7000-8000-00000000010a', {
      actor: { id: ANN, name: 'Olga' },
    });
    const reread = Promise.withResolvers<number>();
    const asked = { first: 0, older: 0 };
    server.use(
      http.get('*/api/notifications', async ({ request }) => {
        if (new URL(request.url).searchParams.has('cursor')) {
          asked.older += 1;
          return HttpResponse.json({ items: [older], nextCursor: null });
        }
        asked.first += 1;
        const status = asked.first === 2 ? await reread.promise : 200;
        return HttpResponse.json({ items: [newer], nextCursor: newer.id }, { status });
      }),
    );
    startTestSession();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    const more = await screen.findByRole('menuitem', { name: 'Show older' });
    const access = accessEvents(queryClient);
    access.emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
    await waitFor(() => {
      expect(asked.first).toBe(2);
    });
    act(() => {
      more.focus();
    });
    await user.keyboard('{Enter}');
    return {
      user,
      more,
      asked,
      stop: access.stop,
      answer: async (status = 200) => {
        reread.resolve(status);
        await waitFor(() => {
          expect(queryClient.isFetching()).toBe(0);
        });
      },
    };
  }

  it('loads the older page once for two presses during a reread (UL-1043)', async () => {
    const { user, more, asked, stop, answer } = await pressDuringReread();
    try {
      expect(more).toHaveAttribute('aria-disabled', 'true');
      expect(within(more).getByLabelText('Loading')).toBeInTheDocument();
      expect(more).toHaveFocus();
      await user.keyboard('{Enter}');
      await answer();

      expect(await screen.findByText('Olga mentioned you in #general')).toBeInTheDocument();
      expect(asked.older).toBe(1);
    } finally {
      stop();
    }
  });

  it('asks for no older page after a sign-out during the reread (UL-1043)', async () => {
    const { asked, stop, answer } = await pressDuringReread();
    try {
      await leaveFromAnotherTab();
      await answer();
      // A next page asked for after the wait would arrive by now.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(asked.older).toBe(0);
    } finally {
      stop();
    }
  });

  it('loads the older page on a second try after a failed reread (UL-1043)', async () => {
    const { user, asked, stop, answer } = await pressDuringReread();
    try {
      await answer(500);
      expect(asked.older).toBe(0);
      await user.click(await screen.findByRole('menuitem', { name: 'Try again' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Show older' }));

      expect(await screen.findByText('Olga mentioned you in #general')).toBeInTheDocument();
    } finally {
      stop();
    }
  });

  it('lists the rows of an api that does not know `task` yet (UL-345)', async () => {
    // An api rolled back under an open tab: its answer is not checked against the schema.
    const old = [
      ...['task_assigned', 'task_blocked', 'task_due_soon'].map((type) => taskItem(type)),
      mention('00000000-0000-7000-8000-0000000000e4'),
    ].map((item, index) => ({
      // JSON leaves an undefined field out.
      ...item,
      task: undefined,
      pullRequest: undefined,
      id: `00000000-0000-7000-8000-0000000000f${String(index)}`,
    }));
    serve({ items: old as unknown as NotificationItem[], nextCursor: null });
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));

    const rows = await screen.findAllByRole('menuitem', { name: /^A task you can no longer see/ });
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).not.toHaveAttribute('href');
    expect(screen.getByRole('menuitem', { name: /^Ann mentioned you/ })).toHaveAttribute('href');
    const data = queryClient.getQueryData<{ pages: { items: unknown[] }[] }>(
      getNotificationListQueryKey(),
    );
    expect(data?.pages[0]?.items).toEqual(
      old.map(() => expect.objectContaining({ task: null, pullRequest: null }) as unknown),
    );
  });

  it('keeps the link of a deadline row whose payload it cannot read (UL-345)', async () => {
    serve({ items: [taskItem('task_due_soon', { payload: { dueAt: 'soon' } })], nextCursor: null });
    await openCenter();

    const row = await screen.findByRole('menuitem', { name: /^New notification/ });
    expect(row).toHaveAttribute('href', '/workspaces/team/projects/WEB/tasks/WEB-7');
  });

  describe('opening a row (UL-344)', () => {
    // The unit test has no app router. Let React handle the click, but keep jsdom's default
    // anchor navigation (which it does not implement) out of the test output.
    async function withoutAnchorNavigation(action: () => Promise<void>) {
      const preventAnchorDefault = (event: Event) => {
        if (event.target instanceof Element && event.target.closest('a[href]')) {
          event.preventDefault();
        }
      };
      document.addEventListener('click', preventAnchorDefault, true);
      try {
        await action();
      } finally {
        document.removeEventListener('click', preventAnchorDefault, true);
      }
    }

    async function clickLink(row: HTMLElement, user: ReturnType<typeof userEvent.setup>) {
      await withoutAnchorNavigation(() => user.click(row));
    }

    async function expectClickReads(item: NotificationItem, name: RegExp, href: string) {
      const readAt = '2026-12-21T10:00:00.000Z';
      const held = holdAnswer(() => HttpResponse.json({ id: item.id, readAt }));
      const reads: string[] = [];
      server.use(
        http.patch('*/api/notifications/:id/read', async ({ params }) => {
          reads.push(String(params.id));
          return held.handler();
        }),
      );
      serve({ items: [item], nextCursor: null });
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(<NotificationCenter />);
      await user.click(screen.getByRole('button', { name: /^Notifications/ }));

      const row = await screen.findByRole('menuitem', { name });
      expect(row).toHaveAttribute('href', href);
      await clickLink(row, user);

      // The answer is still held: opening the row already sent the read, it did not wait for it.
      await held.asked;
      expect(reads).toEqual([item.id]);
      held.answer();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
    }

    it('marks a mention of a channel message read when opened', async () => {
      await expectClickReads(
        mention('00000000-0000-7000-8000-000000000101'),
        /^Ann mentioned you in #general/,
        `/workspaces/team/channels/${CHANNEL}?message=${MESSAGE}`,
      );
    });

    it('marks a mention of a thread reply read when opened', async () => {
      const base = mention('00000000-0000-7000-8000-000000000102').message;
      if (base === null) throw new Error('the mention fixture must have a message');
      await expectClickReads(
        mention('00000000-0000-7000-8000-000000000102', {
          entityId: REPLY,
          payload: {
            channelId: CHANNEL,
            messageId: REPLY,
            parentId: MESSAGE,
            authorId: ANN,
            kind: 'USER',
          },
          message: { ...base, id: REPLY, parentId: MESSAGE },
        }),
        /^Ann mentioned you in #general/,
        `/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${MESSAGE}`,
      );
    });

    it('marks a thread digest read when opened', async () => {
      await expectClickReads(
        digest('00000000-0000-7000-8000-000000000103'),
        /^3 new replies in a thread in #general/,
        `/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${MESSAGE}`,
      );
    });

    it.each(['task_assigned', 'task_blocked', 'task_due_soon'] as const)(
      'marks %s read when opened',
      async (type) => {
        const rowName = {
          task_assigned: /^Ann assigned you WEB-7/,
          task_blocked: /^Ann blocked WEB-7/,
          task_due_soon: /^WEB-7 is due/,
        } as const;
        await expectClickReads(
          taskItem(type, { id: '00000000-0000-7000-8000-000000000104' }),
          rowName[type],
          '/workspaces/team/projects/WEB/tasks/WEB-7',
        );
      },
    );

    it('marks a standup reminder read when opened', async () => {
      await expectClickReads(
        reminder('00000000-0000-7000-8000-000000000105', {
          configId: ANN,
          runId: ANN,
          projectId: ANN,
          localDate: '2026-12-10',
          workspaceSlug: 'team',
          projectKey: 'WEB',
        }),
        /^Time to fill in the standup/,
        '/workspaces/team/projects/WEB/standups/2026-12-10',
      );
    });

    it('marks a review request read when opened', async () => {
      await expectClickReads(reviewItem(), /^Ann asked for your review/, PR_URL);
    });

    it.each([
      ['a mention', mention('00000000-0000-7000-8000-000000000106'), /^Ann mentioned you/],
      ['a review request', reviewItem(), /^Ann asked for your review/],
    ])('marks %s read when it is selected from the keyboard', async (_kind, item, name) => {
      const reads: string[] = [];
      server.use(
        http.patch('*/api/notifications/:id/read', ({ params }) => {
          reads.push(String(params.id));
          return HttpResponse.json({ id: params.id, readAt: '2026-12-21T10:00:00.000Z' });
        }),
      );
      serve({ items: [item], nextCursor: null });
      const user = await openCenter();
      const row = await screen.findByRole('menuitem', { name });

      for (let step = 0; step < 6 && document.activeElement !== row; step += 1) {
        await user.keyboard('{ArrowDown}');
      }
      expect(row).toHaveFocus();
      await withoutAnchorNavigation(() => user.keyboard('{Enter}'));

      await waitFor(() => {
        expect(reads).toEqual([item.id]);
      });
    });

    const asMention = [
      mention('00000000-0000-7000-8000-000000000108'),
      /^Ann mentioned you/,
    ] as const;
    const asReview = [reviewItem(), /^Ann asked for your review/] as const;
    it.each([
      ['a middle click', '[MouseMiddle]', 1, ...asMention],
      ['a click with Cmd', '{Meta>}[MouseLeft]{/Meta}', 1, ...asMention],
      ['a right click', '[MouseRight]', 0, ...asMention],
      ['a middle click on a review request', '[MouseMiddle]', 1, ...asReview],
      ['a right click on a review request', '[MouseRight]', 0, ...asReview],
    ])('sends %s as %s: %i read(s)', async (_, keys, count, item, name) => {
      const reads: string[] = [];
      server.use(
        http.patch('*/api/notifications/:id/read', ({ params }) => {
          reads.push(String(params.id));
          return HttpResponse.json({ id: params.id, readAt: '2026-12-21T10:00:00.000Z' });
        }),
      );
      serve({ items: [item], nextCursor: null });
      const user = await openCenter();
      const row = await screen.findByRole('menuitem', { name });

      await withoutAnchorNavigation(async () => {
        const [press = '', ...rest] = keys.split(/(?=\[)/);
        if (rest.length > 0) await user.keyboard(press);
        await user.pointer({ keys: rest[0]?.replace('{/Meta}', '') ?? press, target: row });
        if (rest.length > 0) await user.keyboard('{/Meta}');
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(reads).toHaveLength(count);
    });

    it('does not mark an already read row again when opened', async () => {
      const item = mention('00000000-0000-7000-8000-000000000107', {
        readAt: '2026-12-21T09:00:00.000Z',
      });
      const reads: string[] = [];
      server.use(
        http.patch('*/api/notifications/:id/read', ({ params }) => {
          reads.push(String(params.id));
          return HttpResponse.json({ id: params.id, readAt: item.readAt });
        }),
      );
      serve({ items: [item], nextCursor: null });
      const user = await openCenter();

      await clickLink(await screen.findByRole('menuitem', { name: /^Ann mentioned you/ }), user);

      expect(reads).toEqual([]);
    });
  });

  it('shows the fallback view for a type this build does not know', async () => {
    serve({
      items: [
        mention('00000000-0000-7000-8000-00000000000b', {
          type: 'something_new',
          entityType: 'SOMETHING',
          message: null,
        }),
      ],
      nextCursor: null,
    });
    await openCenter();

    expect(await screen.findByText('New notification')).toBeInTheDocument();
  });

  it('says so when a mention points at a channel the user can no longer see', async () => {
    serve({
      items: [mention('00000000-0000-7000-8000-00000000000c', HIDDEN)],
      nextCursor: null,
    });
    await openCenter();

    expect(
      await screen.findByText('Someone mentioned you in a channel you can no longer see'),
    ).toBeInTheDocument();
    // Reachable with the arrows, but there is nothing to open.
    const row = screen.getByRole('menuitem', { name: /^Someone .* can no longer see/ });
    expect(row).not.toHaveAttribute('href');
  });

  it('shows the empty state', async () => {
    serve({ items: [], nextCursor: null });
    await openCenter();

    expect(await screen.findByText(/No notifications yet/)).toBeInTheDocument();
  });

  it('shows the error state and retries', async () => {
    serve('error');
    const user = await openCenter();

    expect(await screen.findByText('Could not load notifications.')).toBeInTheDocument();
    serve({ items: [mention('00000000-0000-7000-8000-00000000000d')], nextCursor: null });
    await user.click(screen.getByRole('menuitem', { name: 'Try again' }));
    expect(await screen.findByText('Ann mentioned you in #general')).toBeInTheDocument();
  });

  it('loads the older page on request', async () => {
    const newer = mention('00000000-0000-7000-8000-00000000000f');
    const older = mention('00000000-0000-7000-8000-00000000000e', {
      actor: { id: ANN, name: 'Bob' },
    });
    server.use(
      http.get('*/api/notifications', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('cursor') === newer.id
            ? { items: [older], nextCursor: null }
            : { items: [newer], nextCursor: newer.id },
        ),
      ),
    );
    const user = await openCenter();

    await user.click(await screen.findByRole('menuitem', { name: 'Show older' }));
    expect(await screen.findByText('Bob mentioned you in #general')).toBeInTheDocument();
    expect(screen.getByText('Ann mentioned you in #general')).toBeInTheDocument();
  });

  it('retries with the keyboard from the error state', async () => {
    serve('error');
    const user = await openCenter();
    await screen.findByText('Could not load notifications.');
    serve({ items: [mention('00000000-0000-7000-8000-000000000010')], nextCursor: null });

    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Try again' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Ann mentioned you in #general')).toBeInTheDocument();
  });

  it('reads the list again when the center is opened again', async () => {
    serve({ items: [], nextCursor: null });
    const user = await openCenter();
    await screen.findByText(/No notifications yet/);
    await user.keyboard('{Escape}');

    serve({ items: [mention('00000000-0000-7000-8000-000000000011')], nextCursor: null });
    await user.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('Ann mentioned you in #general')).toBeInTheDocument();
  });

  it('reaches a row without a link with the arrow keys', async () => {
    serve({
      items: [
        mention('00000000-0000-7000-8000-000000000012', HIDDEN),
        mention('00000000-0000-7000-8000-000000000013', HIDDEN),
      ],
      nextCursor: null,
    });
    const user = await openCenter();
    const rows = await screen.findAllByRole('menuitem', { name: /^Someone mentioned you/ });

    // Radix decides which item opens highlighted; walk with the arrows until the second row.
    for (let step = 0; step < 6 && document.activeElement !== rows[1]; step += 1) {
      await user.keyboard('{ArrowDown}');
    }
    expect(rows[1]).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(rows[1]).toBeInTheDocument();
  });
});

describe('unread badge (UL-342)', () => {
  function serveCount(unreadCount: number) {
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount })),
    );
  }

  it('shows no badge while nothing is unread', async () => {
    serveCount(1);
    const { queryClient } = renderWithApi(<NotificationCenter />);
    expect(await screen.findByText('1')).toBeInTheDocument();

    // From 1 to 0, so the answer itself is on screen: before it the bell looks the same.
    serveCount(0);
    await queryClient.invalidateQueries();

    await screen.findByRole('button', { name: 'Notifications' });
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('counts the unread on the bell and names them in the trigger label', async () => {
    serveCount(3);
    renderWithApi(<NotificationCenter />);

    expect(
      await screen.findByRole('button', { name: 'Notifications, 3 unread notifications' }),
    ).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('caps the badge at 99+', async () => {
    serveCount(150);
    renderWithApi(<NotificationCenter />);

    expect(await screen.findByText('99+')).toBeInTheDocument();
  });

  it('reads the count again when a notification arrives live', async () => {
    serveCount(1);
    const { queryClient } = renderWithApi(<NotificationCenter />);
    expect(await screen.findByText('1')).toBeInTheDocument();

    serveCount(2);
    applyNotificationNew(queryClient, {
      notification: mention('00000000-0000-7000-8000-000000000020'),
    });

    expect(await screen.findByText('2')).toBeInTheDocument();
  });

  it('announces a higher count politely, but not the first one or a lower one', async () => {
    serveCount(1);
    const { queryClient } = renderWithApi(<NotificationCenter />);
    expect(await screen.findByText('1')).toBeInTheDocument();
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();

    serveCount(3);
    await queryClient.invalidateQueries();
    expect(await screen.findByText('3')).toBeInTheDocument();
    expect(status).toHaveTextContent('Notifications, 3 unread notifications');

    serveCount(2);
    await queryClient.invalidateQueries();
    expect(await screen.findByText('2')).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
  });
});

describe('reading notifications (UL-343)', () => {
  it('marks an unread row through the api and clears row and badge with no event at all', async () => {
    const item = mention('00000000-0000-7000-8000-000000000021', HIDDEN);
    let count = 1;
    const readAt = '2026-12-21T10:00:00.000Z';
    const reads: string[] = [];
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: count })),
      http.patch('*/api/notifications/:id/read', ({ params }) => {
        count = 0;
        reads.push(String(params.id));
        return HttpResponse.json({ id: params.id, readAt });
      }),
    );
    serve({ items: [item], nextCursor: null });
    const user = userEvent.setup();
    renderWithApi(<NotificationCenter />);
    await user.click(await screen.findByRole('button', { name: /1 unread/ }));
    expect(
      await screen.findByRole('menuitem', { name: /^Someone mentioned you in a channel/ }),
    ).toBeInTheDocument();
    expect(screen.getByText('Unread')).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: /^Mark read/ }));

    await waitFor(() => {
      expect(reads).toEqual([item.id]);
    });
    // The socket is down: the answer goes through the same handler as the event would.
    await waitFor(() => {
      expect(screen.queryByText('Unread')).not.toBeInTheDocument();
    });
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('offers no read button for a row already read', async () => {
    const item = mention('00000000-0000-7000-8000-000000000022', {
      readAt: '2026-12-21T09:00:00.000Z',
    });
    const reads: string[] = [];
    server.use(
      http.patch('*/api/notifications/:id/read', ({ params }) => {
        reads.push(String(params.id));
        return HttpResponse.json({ id: params.id, readAt: item.readAt });
      }),
    );
    serve({ items: [item], nextCursor: null });
    await openCenter();

    expect(
      await screen.findByRole('menuitem', { name: /^Ann mentioned you in #general/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /^Mark read/ })).not.toBeInTheDocument();
    expect(reads).toEqual([]);
  });

  it('read all calls its endpoint and reads every row and the badge with no event at all', async () => {
    const first = mention('00000000-0000-7000-8000-000000000023');
    const second = mention('00000000-0000-7000-8000-000000000024', {
      actor: { id: ANN, name: 'Bob' },
    });
    let count = 2;
    let calls = 0;
    const upTo = new Date().toISOString();
    server.use(
      http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: count })),
      http.patch('*/api/notifications/read-all', () => {
        count = 0;
        calls += 1;
        serve({
          items: [first, second].map((item) => ({ ...item, readAt: upTo })),
          nextCursor: null,
        });
        return HttpResponse.json({ upTo, readCount: 2 });
      }),
    );
    serve({ items: [first, second], nextCursor: null });
    const user = userEvent.setup();
    renderWithApi(<NotificationCenter />);
    await user.click(await screen.findByRole('button', { name: /2 unread/ }));
    expect(await screen.findAllByText('Unread')).toHaveLength(2);

    await user.click(screen.getByRole('menuitem', { name: 'Read all' }));

    await waitFor(() => {
      expect(calls).toBe(1);
    });

    await waitFor(() => {
      expect(screen.queryByText('Unread')).not.toBeInTheDocument();
    });
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  });

  it.each([
    ['en', /^Notifications/, 'Mark read', 'Ann mentioned you in #general', 'Bob mentioned you'],
    ['ru', /^Уведомления/, 'Отметить прочитанным', 'Ann: упоминание в #general', 'Bob: упоминание'],
  ] as const)('names every read button by its row (%s)', async (locale, bell, label, ann, bob) => {
    serve({
      items: [
        mention('00000000-0000-7000-8000-000000000025'),
        mention('00000000-0000-7000-8000-000000000026', { actor: { id: ANN, name: 'Bob' } }),
      ],
      nextCursor: null,
    });
    const user = userEvent.setup();
    renderWithApi(<NotificationCenter />, { locale });
    await user.click(screen.getByRole('button', { name: bell }));

    for (const text of [ann, bob]) {
      expect(
        await screen.findByRole('menuitem', { name: new RegExp(`^${label} ${text}`) }),
      ).toBeInTheDocument();
    }
  });

  const failed = () =>
    HttpResponse.json(
      { statusCode: 404, code: 'notification.not_found', message: 'Notification not found' },
      { status: 404 },
    );

  async function openWithToasts() {
    serve({ items: [mention('00000000-0000-7000-8000-000000000027')], nextCursor: null });
    startTestSession();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(
      <>
        <NotificationCenter />
        <Toaster />
      </>,
    );
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    await user.click(await screen.findByRole('menuitem', { name: /^Mark read/ }));
    return { queryClient, user };
  }

  it('says so when a read fails, and keeps the row unread', async () => {
    server.use(http.patch('*/api/notifications/:id/read', failed));
    const { user } = await openWithToasts();

    expect(await screen.findByText('Could not mark notifications as read.')).toBeInTheDocument();
    expect(screen.getByText('Unread')).toBeInTheDocument();

    // Toasts outlive a test: Escape closes this one, so that the next test starts without it.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByText('Could not mark notifications as read.')).not.toBeInTheDocument();
    });
  });

  it('shows no error to the next account when a read fails late', async () => {
    const held = holdAnswer(failed);
    server.use(http.patch('*/api/notifications/:id/read', held.handler));
    const { queryClient } = await openWithToasts();
    await held.asked;

    await leaveFromAnotherTab();
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(screen.queryByText('Could not mark notifications as read.')).not.toBeInTheDocument();
  });

  it('writes nothing for the next account when a read is answered late', async () => {
    const readAt = '2026-12-21T10:00:00.000Z';
    const held = holdAnswer(() =>
      HttpResponse.json({ id: '00000000-0000-7000-8000-000000000027', readAt }),
    );
    server.use(http.patch('*/api/notifications/:id/read', held.handler));
    const { queryClient } = await openWithToasts();
    await held.asked;

    await leaveFromAnotherTab();
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(screen.getByText('Unread')).toBeInTheDocument();
  });

  it('writes nothing for the next account when a read-all is answered late', async () => {
    const held = holdAnswer(() =>
      HttpResponse.json({ upTo: new Date().toISOString(), readCount: 1 }),
    );
    server.use(http.patch('*/api/notifications/read-all', held.handler));
    serve({ items: [mention('00000000-0000-7000-8000-000000000028')], nextCursor: null });
    startTestSession();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<NotificationCenter />);
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    await screen.findByText('Unread');
    await user.click(screen.getByRole('menuitem', { name: 'Read all' }));
    await held.asked;
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await leaveFromAnotherTab();
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(screen.getByText('Unread')).toBeInTheDocument();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
