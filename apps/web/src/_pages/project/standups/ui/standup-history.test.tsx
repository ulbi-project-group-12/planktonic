import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { StandupHistory } from './standup-history';

const slug = 'my-team';
const key = 'WEB';
const url = `/api/workspaces/${slug}/projects/${key}/standup/runs`;
const channelId = '019a8f00-0000-7000-8000-000000000101';
const questions = [{ id: '019a8f00-0000-7000-8000-000000000201', text: 'Что сделал?' }];

function run(localDate: string, answerCount: number | null) {
  return {
    id: `019a8f00-0000-7000-8000-0000000003${localDate.slice(-2)}`,
    localDate,
    questions,
    channelId: answerCount === null ? null : channelId,
    threadRootId: answerCount === null ? null : '019a8f00-0000-7000-8000-000000000401',
    answerCount,
    createdAt: `${localDate}T00:00:00.000Z`,
  };
}

it('lists the days newest first and pages back in time', async () => {
  const requested: (string | null)[] = [];
  server.use(
    http.get(url, ({ request }) => {
      const before = new URL(request.url).searchParams.get('before');
      requested.push(before);
      return before === null
        ? HttpResponse.json({
            runs: [run('2026-12-10', 3), run('2026-12-09', 1)],
            nextBefore: '2026-12-09',
          })
        : HttpResponse.json({ runs: [run('2026-12-08', 0)], nextBefore: null });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupHistory workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  const latest = await screen.findByRole('link', { name: /10 декабря 2026/ });
  expect(latest).toHaveAttribute('href', `/workspaces/${slug}/projects/${key}/standups/2026-12-10`);
  expect(screen.getByText('3 ответа')).toBeInTheDocument();
  expect(screen.getByText('1 ответ')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Показать более ранние дни' }));

  expect(await screen.findByRole('link', { name: /8 декабря 2026/ })).toBeInTheDocument();
  expect(screen.getByText('Нет ответов')).toBeInTheDocument();
  expect(requested).toEqual([null, '2026-12-09']);
  expect(
    screen.queryByRole('button', { name: 'Показать более ранние дни' }),
  ).not.toBeInTheDocument();
});

it('says the channel is closed instead of a count the reader may not see', async () => {
  server.use(
    http.get(url, () => HttpResponse.json({ runs: [run('2026-12-10', null)], nextBefore: null })),
  );
  renderWithApi(<StandupHistory workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByText('Канал стендапа вам закрыт')).toBeInTheDocument();
});

it('explains an empty history', async () => {
  server.use(http.get(url, () => HttpResponse.json({ runs: [], nextBefore: null })));
  renderWithApi(<StandupHistory workspaceSlug={slug} projectKey={key} />, { locale: 'en' });

  expect(
    await screen.findByText('No standup days yet: the first one appears after the scheduled time.'),
  ).toBeInTheDocument();
});

it.each([
  { status: 500, kept: true },
  { status: 429, kept: true },
  { status: 401, kept: false },
  { status: 403, kept: false },
  { status: 404, kept: false },
])('a refresh that fails with $status keeps the loaded days: $kept (UL-854)', async (failed) => {
  server.use(
    http.get(url, () => HttpResponse.json({ runs: [run('2026-12-10', 3)], nextBefore: null })),
  );
  const { queryClient } = renderWithApi(<StandupHistory workspaceSlug={slug} projectKey={key} />);
  expect(await screen.findByText('3 answers')).toBeInTheDocument();

  server.use(http.get(url, () => HttpResponse.json(null, { status: failed.status })));
  await act(() => queryClient.refetchQueries());

  expect(await screen.findByText('Couldn’t load the standup history')).toBeInTheDocument();
  expect(screen.queryAllByText('3 answers')).toHaveLength(failed.kept ? 1 : 0);
});
