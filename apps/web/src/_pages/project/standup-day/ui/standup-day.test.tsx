import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSocket, type StandupParticipation } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { StandupDay } from './standup-day';

const slug = 'my-team';
const key = 'WEB';
const runUrl = `/api/workspaces/${slug}/projects/${key}/standup/runs/2026-12-10`;
const channelId = '019a8f00-0000-7000-8000-000000000101';
const rootId = '019a8f00-0000-7000-8000-000000000401';
const ada = '019a8f00-0000-7000-8000-000000000501';
const maria = '019a8f00-0000-7000-8000-000000000502';

const run = {
  id: '019a8f00-0000-7000-8000-000000000310',
  localDate: '2026-12-10',
  questions: [
    { id: '019a8f00-0000-7000-8000-000000000201', text: 'Что сделал?' },
    { id: '019a8f00-0000-7000-8000-000000000202', text: 'Что мешает?' },
  ],
  channelId,
  threadRootId: rootId,
  answerCount: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  myAnswer: null,
  canAnswer: false,
  participation: null as StandupParticipation | null,
};

function reply(id: string, authorId: string, body: string, deletedAt: string | null = null) {
  return {
    id,
    channelId,
    authorId,
    clientMsgId: id,
    body,
    createdAt: '2026-12-10T01:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt,
    deletedByModerator: false,
    parentId: rootId,
    threadSeq: 1,
  };
}

function members() {
  return http.get(`/api/workspaces/${slug}/members`, () =>
    HttpResponse.json([
      { userId: ada, name: 'Ada', role: 'MEMBER' },
      { userId: maria, name: 'Maria', role: 'MEMBER' },
    ]),
  );
}

it('shows the questions of the day and its answers, deleted ones left out', async () => {
  server.use(
    http.get(runUrl, () => HttpResponse.json(run)),
    http.get(`/api/channels/${channelId}/messages/${rootId}/replies`, () =>
      HttpResponse.json({
        root: {},
        replies: [
          reply('019a8f00-0000-7000-8000-000000000601', ada, 'Сделала поиск'),
          reply(
            '019a8f00-0000-7000-8000-000000000602',
            maria,
            'secret',
            '2026-12-10T02:00:00.000Z',
          ),
        ],
        hasMore: false,
      }),
    ),
    members(),
  );
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

  expect(await screen.findByRole('heading', { name: /10 декабря 2026/ })).toBeInTheDocument();
  expect(screen.getByText('Что сделал?')).toBeInTheDocument();
  expect(screen.getByText('Что мешает?')).toBeInTheDocument();
  expect(await screen.findByText('Сделала поиск')).toBeInTheDocument();
  expect(await screen.findByText('Ada')).toBeInTheDocument();
  expect(screen.queryByText('secret')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Открыть ветку в канале' })).toHaveAttribute(
    'href',
    `/workspaces/${slug}/channels/${channelId}?thread=${rootId}`,
  );
});

it('hides the answers of a channel the reader cannot open', async () => {
  server.use(
    http.get(runUrl, () =>
      HttpResponse.json({ ...run, channelId: null, threadRootId: null, answerCount: null }),
    ),
  );
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

  expect(
    await screen.findByText('Канал стендапа вам закрыт, поэтому ответы скрыты.'),
  ).toBeInTheDocument();
});

it('says there was no standup on a day without one', async () => {
  server.use(
    http.get(runUrl, () =>
      HttpResponse.json(
        { statusCode: 404, code: 'standup.run_not_found', message: 'Standup day not found' },
        { status: 404 },
      ),
    ),
  );
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

  expect(await screen.findByText('В этот день стендапа не было')).toBeInTheDocument();
});

it('says the project is missing when the project itself is not found', async () => {
  server.use(
    http.get(runUrl, () =>
      HttpResponse.json(
        { statusCode: 404, code: 'project.not_found', message: 'Project not found' },
        { status: 404 },
      ),
    ),
  );
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

  expect(await screen.findByText('Проект не найден')).toBeInTheDocument();
  expect(screen.queryByText('В этот день стендапа не было')).not.toBeInTheDocument();
});

it('shows an answer as its message: questions, quotes and links to this project tasks', async () => {
  // The body the api builds (`standup-answer-body.spec.ts` holds it to this shape).
  const body = [
    '**Что сделал?**',
    '> Закрыл WEB-12 и WEB-13, смотри [PR](https://github.com/o/r/pull/1)\n> OPS-7',
    '**Что мешает?**',
    '> \\-',
    '**Что дальше?**',
    '> - ```\n>   code\n>   ```\n> \\<script>',
    '**Ещё?**',
    '> нет',
  ].join('\n\n');
  server.use(
    http.get(runUrl, () => HttpResponse.json(run)),
    http.get(`/api/channels/${channelId}/messages/${rootId}/replies`, () =>
      HttpResponse.json({
        root: {},
        replies: [reply('019a8f00-0000-7000-8000-000000000601', ada, body)],
        hasMore: false,
      }),
    ),
    members(),
    // WEB-13 is a task the reader may not see: the api leaves it out, and its key stays text.
    http.get(`/api/workspaces/${slug}/projects/${key}/tasks/mentions`, () =>
      HttpResponse.json([{ key: 'WEB-12', title: 'Search', status: 'DONE' }]),
    ),
  );
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

  expect(await screen.findByRole('link', { name: 'WEB-12 Search' })).toHaveAttribute(
    'href',
    `/workspaces/${slug}/projects/${key}/tasks/WEB-12`,
  );
  expect(screen.getByRole('link', { name: 'PR' })).toHaveAttribute(
    'href',
    'https://github.com/o/r/pull/1',
  );
  await waitFor(() => {
    expect(screen.queryByRole('link', { name: 'WEB-13' })).not.toBeInTheDocument();
  });
  expect(screen.getByText('WEB-13')).toBeInTheDocument();
  // Another project's key is plain text.
  expect(screen.queryByRole('link', { name: 'OPS-7' })).not.toBeInTheDocument();
  expect(screen.getByText('-').closest('blockquote')).not.toBeNull();
  expect(screen.getByText('<script>').closest('blockquote')).not.toBeNull();
  // Nothing swallowed the question after the code block.
  expect(screen.getByText('Ещё?').closest('blockquote')).toBeNull();
  expect(screen.getByText('нет')).toBeInTheDocument();
});

// No random spread: a catch-up reads at once.
beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const adaPerson = { id: ada, name: 'Ada' };
const mariaPerson = { id: maria, name: 'Maria' };

/** The day and its thread as the server holds them now. */
function serveLive(participation: StandupParticipation | null) {
  const state = {
    run: { ...run, participation },
    replies: [] as ReturnType<typeof reply>[],
  };
  server.use(
    http.get(runUrl, () => HttpResponse.json(state.run)),
    http.get(`/api/channels/${channelId}/messages/${rootId}/replies`, () =>
      HttpResponse.json({ root: {}, replies: state.replies, hasMore: false }),
    ),
    members(),
  );
  return state;
}

/** What the transport does when the server sends `event`. */
function receive(event: 'thread:reply:new' | 'connect', payload?: unknown) {
  act(() => {
    for (const listener of getSocket().listeners(event)) {
      (listener as (payload?: unknown) => void)(payload);
    }
  });
}

const show = () =>
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
  });

const namesIn = (list: string) =>
  within(screen.getByRole('list', { name: list }))
    .queryAllByRole('listitem')
    .map((item) => item.textContent);

it('counts who has answered and follows a new answer without a reload', async () => {
  const state = serveLive({ answered: [], pending: [adaPerson, mariaPerson] });
  show();
  expect(await screen.findByText('Ответили 0 из 2')).toBeInTheDocument();
  expect(namesIn('Ответили')).toEqual([]);
  expect(namesIn('Ещё не ответили')).toEqual(['Ada', 'Maria']);
  expect(await screen.findByText('Пока никто не ответил.')).toBeInTheDocument();

  const posted = reply('019a8f00-0000-7000-8000-000000000601', maria, 'Сделала поиск');
  state.run.participation = { answered: [mariaPerson], pending: [adaPerson] };
  state.replies = [posted];
  receive('thread:reply:new', { reply: posted });

  expect(await screen.findByText('Ответил 1 из 2')).toBeInTheDocument();
  expect(namesIn('Ответили')).toEqual(['Maria']);
  expect(namesIn('Ещё не ответили')).toEqual(['Ada']);
  expect(await screen.findByText('Сделала поиск')).toBeInTheDocument();
});

it('catches up on a reconnect with an answer whose event was lost', async () => {
  const state = serveLive({ answered: [], pending: [adaPerson] });
  show();
  await screen.findByText('Ответили 0 из 1');

  state.run.participation = { answered: [adaPerson], pending: [] };
  receive('connect');

  expect(await screen.findByText('Ответил 1 из 1')).toBeInTheDocument();
});

it('takes the names away once the channel or the project is closed to the reader', async () => {
  const state = serveLive({ answered: [adaPerson], pending: [mariaPerson] });
  const open = state.run;
  show();
  await screen.findByText('Ответил 1 из 2');

  state.run = {
    ...open,
    channelId: null as never,
    threadRootId: null as never,
    participation: null,
  };
  receive('connect');
  await screen.findByText('Канал стендапа вам закрыт, поэтому ответы скрыты.');
  expect(screen.getByRole('main')).not.toHaveTextContent(/Ada|Maria|Ответил/);

  state.run = open;
  receive('connect');
  await screen.findByText('Ответил 1 из 2');
  server.use(
    http.get(runUrl, () =>
      HttpResponse.json(
        { statusCode: 404, code: 'project.not_found', message: 'Project not found' },
        { status: 404 },
      ),
    ),
  );
  receive('connect');
  await screen.findByText('Проект не найден');
  expect(screen.getByRole('main')).not.toHaveTextContent(/Ada|Maria|Ответил/);
});

it('keeps the answers and the count through a failed re-read, not through a refused one', async () => {
  const state = serveLive({ answered: [adaPerson], pending: [] });
  state.replies = [reply('019a8f00-0000-7000-8000-000000000601', ada, 'Сделала поиск')];
  const { queryClient } = show();
  await screen.findByText('Сделала поиск');
  const repliesUrl = `/api/channels/${channelId}/messages/${rootId}/replies`;
  const settle = () =>
    waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

  server.use(
    http.get(runUrl, () => HttpResponse.error()),
    http.get(repliesUrl, () => HttpResponse.error()),
  );
  receive('connect');
  await settle();
  expect(screen.getByText('Сделала поиск')).toBeInTheDocument();
  expect(screen.getByText('Ответил 1 из 1')).toBeInTheDocument();

  const refusal = { statusCode: 404, code: 'channel.not_found', message: 'Channel not found' };
  server.use(http.get(repliesUrl, () => HttpResponse.json(refusal, { status: 404 })));
  receive('connect');
  expect(await screen.findByText('Не удалось загрузить ответы')).toBeInTheDocument();
  // The day itself could not be read again, but its channel is closed: the names go too.
  expect(screen.queryByText('Ответил 1 из 1')).not.toBeInTheDocument();
  expect(screen.getByRole('main')).not.toHaveTextContent(/Ada/);
  // Offline again after the refusal: the cached answers do not come back.
  server.use(http.get(repliesUrl, () => HttpResponse.error()));
  receive('connect');
  await settle();
  expect(screen.queryByText('Сделала поиск')).not.toBeInTheDocument();
});

it('shows nothing of the first account to the next one in the same tab', async () => {
  startTestSession();
  serveLive({ answered: [adaPerson], pending: [mariaPerson] });
  const first = show();
  await screen.findByText('Ответил 1 из 2');
  const late = holdAnswer(() =>
    HttpResponse.json({
      ...run,
      participation: { answered: [adaPerson, mariaPerson], pending: [] },
    }),
  );
  server.use(http.get(runUrl, late.handler, { once: true }));
  receive('connect');
  await late.asked;

  first.unmount();
  await leaveFromAnotherTab({ queryClient: first.queryClient, nextUserSignsIn: true });
  serveLive({ answered: [], pending: [{ id: rootId, name: 'Bob' }] });
  renderWithApi(<StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" />, {
    locale: 'ru',
    queryClient: first.queryClient,
  });
  late.answer();

  expect(await screen.findByText('Ответили 0 из 1')).toBeInTheDocument();
  await waitFor(() => {
    expect(first.queryClient.isFetching()).toBe(0);
  });
  expect(screen.getByRole('main')).not.toHaveTextContent(/Ada|Maria/);
});

it('keeps the lists of a large project closed until asked, through an update too', async () => {
  const people = Array.from({ length: 9 }, (_, index) => ({
    id: `019a8f00-0000-7000-8000-00000000070${String(index)}`,
    name: `Person ${String(index)}`,
  }));
  const state = serveLive({ answered: [], pending: people });
  show();
  await screen.findByText('Ответили 0 из 9');
  expect(screen.getByText('Person 0')).not.toBeVisible();

  await userEvent.click(screen.getByText('Кто ответил, а кто ещё нет'));
  expect(screen.getByText('Person 0')).toBeVisible();

  state.run.participation = { answered: people.slice(0, 5), pending: people.slice(5) };
  receive('connect');
  await screen.findByText('Ответили 5 из 9');
  expect(screen.getByText('Person 0')).toBeVisible();
});
