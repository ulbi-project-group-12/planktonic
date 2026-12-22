import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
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
