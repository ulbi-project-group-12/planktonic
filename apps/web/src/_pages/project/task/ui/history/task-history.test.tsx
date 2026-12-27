import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListTaskEventsResponse, TaskEventResponse } from '@app/contracts';
import { sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskHistory } from './task-history';

// Saved deadlines are shown in the reader's zone: fix it, so the machine's does not matter.
vi.mock('@/entities/task', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/entities/task')>()),
  dueAtTimeZone: () => 'Asia/Tokyo',
}));

const SLUG = 'task-history';
const KEY = 'WEB';
const EVENTS_URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12/events`;
const ann = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Анна' };

function event(id: string, overrides: Partial<TaskEventResponse> = {}): TaskEventResponse {
  return {
    id,
    kind: 'TITLE',
    actorType: 'USER',
    actor: ann,
    deliveryId: null,
    before: 'Старое название',
    after: 'Новое название',
    createdAt: '2026-12-03T09:00:00.000Z',
    ...overrides,
  };
}

function useHistory(pages: Record<string, ListTaskEventsResponse>) {
  const requests: (string | null)[] = [];
  server.use(
    http.get(EVENTS_URL, ({ request }) => {
      const beforeId = new URL(request.url).searchParams.get('beforeId');
      requests.push(beforeId);
      const page = pages[beforeId ?? 'first'];
      return page ? HttpResponse.json(page) : HttpResponse.json({}, { status: 500 });
    }),
  );
  return requests;
}

const view = (version = 1) => (
  <TaskHistory workspaceSlug={SLUG} projectKey={KEY} taskKey="WEB-12" version={version} />
);

describe('TaskHistory', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows who changed which field, from what to what, one group per save', async () => {
    useHistory({
      first: {
        events: [
          event('3', { kind: 'DESCRIPTION', before: 'Было так', after: 'Стало так' }),
          event('2'),
          event('1', {
            kind: 'STATUS',
            before: 'TODO',
            after: 'IN_PROGRESS',
            createdAt: '2026-12-02T09:00:00.000Z',
          }),
        ],
        nextCursor: null,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    const list = await screen.findByRole('list', { name: 'История' });
    const groups = within(list)
      .getAllByRole('listitem')
      .filter((item) => item.parentElement === list);
    expect(groups).toHaveLength(2);
    expect(within(groups[0]!).getByText('Анна')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Название:')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Старое название')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Новое название')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Описание')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Было так')).toBeInTheDocument();
    expect(within(groups[0]!).getByText('Стало так')).toBeInTheDocument();
    // A status category is drawn as the card's chip, in the reader's language.
    expect(within(groups[1]!).getByText('Сделать')).toBeInTheDocument();
    expect(within(groups[1]!).getByText('В работе')).toBeInTheDocument();
  });

  it('shows a GitHub change without a person, an unknown kind and an empty value', async () => {
    useHistory({
      first: {
        events: [
          event('3', {
            actorType: 'GITHUB',
            actor: null,
            deliveryId: 'delivery-1',
            kind: 'STATUS',
            before: 'Review',
            after: 'Done',
          }),
          event('2', {
            kind: 'SOMETHING_NEW',
            before: 'x',
            after: 'y',
            createdAt: '2026-12-02T09:00:00.000Z',
          }),
          event('1', {
            kind: 'ASSIGNEE',
            before: null,
            after: 'Борис',
            createdAt: '2026-12-01T09:00:00.000Z',
          }),
        ],
        nextCursor: null,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findByText('GitHub')).toBeInTheDocument();
    expect(screen.getByText('Review')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Поле SOMETHING_NEW:')).toBeInTheDocument();
    expect(screen.getByText('Исполнитель:')).toBeInTheDocument();
    expect(screen.getByText('нет')).toBeInTheDocument();
    expect(screen.getByText('Борис')).toBeInTheDocument();
  });

  it('names a user event without a person «unknown» and survives a prototype-named kind', async () => {
    useHistory({
      first: {
        events: [
          event('2', { actor: null, kind: 'constructor', before: 'a', after: 'b' }),
          event('1', {
            kind: 'DUE_AT',
            before: '2026-12-05T00:00:00.000Z',
            after: '5',
            createdAt: '2026-12-01T09:00:00.000Z',
          }),
        ],
        nextCursor: null,
      },
    });

    renderWithApi(view());

    expect(await screen.findByText('Unknown user')).toBeInTheDocument();
    expect(screen.queryByText('System')).not.toBeInTheDocument();
    expect(screen.getByText('Field constructor:')).toBeInTheDocument();
    // A due day saved as UTC midnight stays that day in every time zone; loose text stays text.
    expect(screen.getByText('Dec 5, 2026')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
  });

  it('loads earlier changes by the cursor of the previous page', async () => {
    const requests = useHistory({
      first: { events: [event('9')], nextCursor: '9' },
      '9': {
        events: [event('4', { before: 'Самое первое', createdAt: '2026-11-01T09:00:00.000Z' })],
        nextCursor: null,
      },
    });

    renderWithApi(view());

    await userEvent.click(await screen.findByRole('button', { name: 'Show earlier changes' }));
    expect(await screen.findByText('Самое первое')).toBeInTheDocument();
    expect(requests).toEqual([null, '9']);
    expect(screen.queryByRole('button', { name: 'Show earlier changes' })).not.toBeInTheDocument();
  });

  it('says so when nothing has changed yet', async () => {
    useHistory({ first: { events: [], nextCursor: null } });
    renderWithApi(view());
    expect(await screen.findByText('No changes yet')).toBeInTheDocument();
  });

  it('offers a retry when the history cannot be loaded', async () => {
    useHistory({});
    renderWithApi(view());
    expect(await screen.findByText('Couldn’t load the history')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('refetches the history when the card reports a new version', async () => {
    const requests = useHistory({ first: { events: [event('1')], nextCursor: null } });
    const { rerender } = renderWithApi(view(1));
    await screen.findByText('Новое название');
    expect(requests).toHaveLength(1);

    rerender(view(2));
    await expect.poll(() => requests.length).toBe(2);
  });

  it('shows blocking and unblocking with both sides (UL-304), and a priority change', async () => {
    useHistory({
      first: {
        events: [
          event('3', { kind: 'BLOCKED', before: 'Waiting for the API', after: null }),
          event('2', {
            kind: 'BLOCKED',
            before: null,
            after: 'Waiting for the design',
            createdAt: '2026-12-02T09:00:00.000Z',
          }),
          event('1', {
            kind: 'PRIORITY',
            before: 'Medium',
            after: 'Urgent',
            createdAt: '2026-12-01T09:00:00.000Z',
          }),
        ],
        nextCursor: null,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findAllByText('Блокировка')).toHaveLength(2);
    expect(screen.getByText('Waiting for the API')).toBeInTheDocument();
    expect(screen.getByText('Waiting for the design')).toBeInTheDocument();
    expect(screen.getAllByText('нет')).toHaveLength(2);
    expect(screen.getByText('Приоритет:')).toBeInTheDocument();
    expect(screen.getByText('Средний')).toBeInTheDocument();
    expect(screen.getByText('Срочный')).toBeInTheDocument();
  });

  it('shows a saved deadline in the reader’s format, not as stored (UL-304)', async () => {
    useHistory({
      first: {
        events: [event('1', { kind: 'DUE_AT', before: null, after: '2026-12-20 15:00 UTC' })],
        nextCursor: null,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    // 15:00 UTC is midnight of the next day in the reader's zone.
    expect(await screen.findByText(/21 дек\. 2026 г\., 0:00/)).toBeInTheDocument();
    expect(screen.queryByText(/UTC/)).not.toBeInTheDocument();
  });

  it('shows a saved deadline it cannot read as it is (UL-304)', async () => {
    useHistory({
      first: {
        events: [
          event('1', { kind: 'DUE_AT', before: '2026-13-45', after: '2026-13-45 99:99 UTC' }),
        ],
        nextCursor: null,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findByText('2026-13-45')).toBeInTheDocument();
    expect(screen.getByText('2026-13-45 99:99 UTC')).toBeInTheDocument();
  });

  const pullRequest = {
    number: 12,
    title: '<b>WEB-12</b> Sign in',
    url: 'https://github.com/acme/web/pull/12',
  };
  const moved = (change: Partial<TaskEventResponse> = {}) =>
    event('5', {
      actorType: 'GITHUB',
      actor: null,
      kind: 'STATUS',
      before: 'Code review 2',
      after: 'Shipped',
      pullRequest,
      ...change,
    });

  it('links a GitHub move to its pull request, in a new tab (UL-329)', async () => {
    useHistory({ first: { events: [moved()], nextCursor: null } });
    renderWithApi(view());

    const link = await screen.findByRole('link', {
      name: 'Pull request #12: <b>WEB-12</b> Sign in',
    });
    expect(link).toHaveTextContent('#12');
    expect(link).toHaveAttribute('href', pullRequest.url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    // The mark of GitHub stands before the word.
    expect(screen.getByText('GitHub').closest('header')!.querySelector('svg')).not.toBeNull();
    // The names are those saved with the event: the board is not asked.
    expect(screen.getByText('Code review 2')).toBeInTheDocument();
    expect(screen.getByText('Shipped')).toBeInTheDocument();
  });

  it('names the link in Russian (UL-329)', async () => {
    useHistory({ first: { events: [moved()], nextCursor: null } });
    renderWithApi(view(), { locale: 'ru' });
    expect(
      await screen.findByRole('link', { name: 'Пул-реквест #12: <b>WEB-12</b> Sign in' }),
    ).toBeInTheDocument();
  });

  it.each([null, undefined])(
    'shows a GitHub move without a pull request (%s) without link or number (UL-329)',
    async (none) => {
      useHistory({ first: { events: [moved({ pullRequest: none })], nextCursor: null } });
      renderWithApi(view());
      expect(await screen.findByText('GitHub')).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(screen.queryByText(/#/)).not.toBeInTheDocument();
    },
  );

  it.each(['javascript:alert(1)', 'https://github.com.example.com/a/b/pull/12'])(
    'makes no link of %s (UL-329)',
    async (url) => {
      useHistory({
        first: { events: [moved({ pullRequest: { ...pullRequest, url } })], nextCursor: null },
      });
      renderWithApi(view());
      expect(await screen.findByText('#12')).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    },
  );

  it('leaves the row of a person as it was, whatever it carries (UL-329)', async () => {
    useHistory({ first: { events: [event('1', { pullRequest })], nextCursor: null } });
    renderWithApi(view());
    await screen.findByText('Анна');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(/#12/)).not.toBeInTheDocument();
    const header = screen.getByText('Анна').closest('header')!;
    expect(header.querySelector('svg')).toBeNull();
  });

  // jsdom lays nothing out: the line that may hold the link must be there without it too, and the
  // date must not stand in that line (UL-836).
  it('gives the header of a GitHub move the same lines with and without the link (UL-329)', async () => {
    const lines = async () => {
      const { unmount } = renderWithApi(view());
      const header = (await screen.findByText('GitHub')).closest('header')!;
      const shape = [...header.children].map((line) => [line.tagName, line.className]);
      expect(header).toHaveClass('flex-col');
      expect(header).not.toHaveClass('flex-wrap');
      unmount();
      return shape;
    };
    useHistory({ first: { events: [moved()], nextCursor: null } });
    const withLink = await lines();
    useHistory({ first: { events: [moved({ pullRequest: null })], nextCursor: null } });
    await expect(lines()).resolves.toEqual(withLink);
  });
});
