import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { StandupSettings } from './standup-settings';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

const slug = 'my-team';
const key = 'WEB';
const url = `/api/workspaces/${slug}/projects/${key}/standup`;
const daily = '019a8f00-0000-7000-8000-000000000101';
const random = '019a8f00-0000-7000-8000-000000000102';

const channels = [
  { id: daily, name: 'daily', description: '', type: 'PUBLIC', archivedAt: null },
  { id: random, name: 'random', description: '', type: 'PUBLIC', archivedAt: null },
  {
    id: '019a8f00-0000-7000-8000-000000000103',
    name: 'secret',
    description: '',
    type: 'PRIVATE',
    archivedAt: null,
  },
  {
    id: '019a8f00-0000-7000-8000-000000000104',
    name: 'old',
    description: '',
    type: 'PUBLIC',
    archivedAt: '2026-12-01T10:00:00.000Z',
  },
];

const savedConfig = {
  channelId: daily,
  questions: [
    { id: '019a8f00-0000-7000-8000-000000000201', text: 'Что сделал?' },
    { id: '019a8f00-0000-7000-8000-000000000202', text: 'Что мешает?' },
  ],
  localTime: '09:30',
  days: [1, 3, 5],
  tz: 'Europe/Moscow',
  enabled: true,
  updatedAt: '2026-12-10T10:00:00.000Z',
};

function useChannelList() {
  server.use(
    http.get(`/api/workspaces/${slug}/projects/${key}/channels`, () => HttpResponse.json(channels)),
  );
}

const questionInputs = () =>
  within(screen.getByRole('group', { name: 'Вопросы' })).getAllByRole('textbox');

it('fills a new standup with the default questions and saves it', async () => {
  useChannelList();
  let sent: unknown;
  server.use(
    http.get(url, () => HttpResponse.json({ config: null, canManage: true })),
    http.put(url, async ({ request }) => {
      sent = await request.json();
      return HttpResponse.json({
        config: { ...savedConfig, ...(sent as object), updatedAt: '2026-12-10T11:00:00.000Z' },
        canManage: true,
      });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByRole('heading', { name: 'Стендап' })).toBeInTheDocument();
  expect(questionInputs().map((input) => (input as HTMLInputElement).value)).toEqual([
    'Что сделал?',
    'Что планируешь?',
    'Что мешает?',
  ]);

  // Only active public channels can hold the day's thread.
  await user.click(screen.getByRole('button', { name: 'Канал' }));
  expect(screen.getByRole('option', { name: '# daily' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: '# secret' })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: '# old' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('option', { name: '# daily' }));

  await user.click(screen.getByRole('checkbox', { name: 'Сб' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Настройки стендапа сохранены')).toBeInTheDocument();
  expect(sent).toMatchObject({
    channelId: daily,
    enabled: true,
    localTime: '10:00',
    days: [1, 2, 3, 4, 5, 6],
    questions: [{ text: 'Что сделал?' }, { text: 'Что планируешь?' }, { text: 'Что мешает?' }],
  });
});

it('adds, removes and reorders questions, keeping the saved ids', async () => {
  useChannelList();
  let sent: { questions?: unknown; enabled?: unknown } = {};
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, canManage: true })),
    http.put(url, async ({ request }) => {
      sent = (await request.json()) as typeof sent;
      return HttpResponse.json({ config: savedConfig, canManage: true });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  expect(questionInputs()).toHaveLength(2);

  await user.click(screen.getByRole('button', { name: 'Добавить вопрос' }));
  await user.type(questionInputs()[2]!, 'Нужна помощь?');
  await user.click(screen.getByRole('button', { name: 'Поднять вопрос 2' }));
  await user.click(screen.getByRole('button', { name: 'Удалить вопрос 1' }));
  await user.click(screen.getByRole('switch', { name: 'Стендап включён' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  await waitFor(() => {
    expect(sent.questions).toEqual([
      { id: savedConfig.questions[0]!.id, text: 'Что сделал?' },
      { text: 'Нужна помощь?' },
    ]);
  });
  expect(sent.enabled).toBe(false);
});

it('shows localised validation and sends nothing for an empty question or no days', async () => {
  useChannelList();
  const put = vi.fn();
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, canManage: true })),
    http.put(url, () => {
      put();
      return HttpResponse.json({ config: savedConfig, canManage: true });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  await user.clear(questionInputs()[0]!);
  for (const day of ['Пн', 'Ср', 'Пт']) {
    await user.click(screen.getByRole('checkbox', { name: day }));
  }
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Введите вопрос')).toBeInTheDocument();
  expect(screen.getByText('Выберите хотя бы один день')).toBeInTheDocument();
  expect(put).not.toHaveBeenCalled();
});

it('warns about the hours daylight saving shifts', async () => {
  useChannelList();
  server.use(
    http.get(url, () =>
      HttpResponse.json({ config: { ...savedConfig, localTime: '02:30' }, canManage: true }),
    ),
  );
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByText(/С 01:00 до 03:00 переводят часы/)).toBeInTheDocument();
});

it('shows the settings read-only to a member without the admin role', async () => {
  useChannelList();
  server.use(http.get(url, () => HttpResponse.json({ config: savedConfig, canManage: false })));
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(
    await screen.findByText(
      'Менять настройки стендапа могут только администраторы проекта и пространства.',
    ),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Сохранить' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Добавить вопрос' })).not.toBeInTheDocument();
  for (const input of questionInputs()) expect(input).toBeDisabled();
});

it('puts the server’s channel refusal next to the channel and a 403 over the form', async () => {
  useChannelList();
  let status = 400;
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, canManage: true })),
    http.put(url, () =>
      status === 400
        ? HttpResponse.json(
            {
              statusCode: 400,
              code: 'validation.failed',
              message: 'Validation failed',
              issues: [
                {
                  path: 'channelId',
                  code: 'standup.channel_invalid',
                  message: 'Pick an active public channel of this project',
                },
              ],
            },
            { status: 400 },
          )
        : HttpResponse.json(
            {
              statusCode: 403,
              code: 'standup.manage_forbidden',
              message: 'Standup settings change forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          ),
    ),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(
    await screen.findByText('Выберите активный открытый канал этого проекта.'),
  ).toBeInTheDocument();

  status = 403;
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(
    await screen.findByText(
      'Настраивать стендап могут только администраторы проекта и пространства.',
    ),
  ).toBeInTheDocument();
});

it('speaks English in English', async () => {
  useChannelList();
  server.use(http.get(url, () => HttpResponse.json({ config: null, canManage: true })));
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />);

  expect(await screen.findByRole('heading', { name: 'Standup' })).toBeInTheDocument();
  expect(screen.getByDisplayValue('What did you do?')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Sun' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Mon' })).toBeChecked();
});
