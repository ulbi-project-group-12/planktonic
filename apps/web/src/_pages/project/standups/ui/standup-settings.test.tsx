import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it, vi } from 'vitest';
import { subscribeToChannelAccess } from '@/entities/channel';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { StandupSettings } from './standup-settings';

// The weekday checkboxes are Radix, which sizes its hidden native input with ResizeObserver;
// jsdom lacks it.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

const slug = 'my-team';
const key = 'WEB';
const url = `/api/workspaces/${slug}/projects/${key}/standup`;
const daily = '019a8f00-0000-7000-8000-000000000101';
const random = '019a8f00-0000-7000-8000-000000000102';

// The api offers the project's active public channels (UL-370): private and archived ones
// never reach the form, apart from an archived configured channel.
const channels = [
  { id: daily, name: 'daily', archivedAt: null },
  { id: random, name: 'random', archivedAt: null },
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

const questionInputs = () =>
  within(screen.getByRole('group', { name: 'Вопросы' })).getAllByRole('textbox');

it('fills a new standup with the default questions and saves it', async () => {
  let sent: unknown;
  server.use(
    http.get(url, () => HttpResponse.json({ config: null, channels, canManage: true })),
    http.put(url, async ({ request }) => {
      sent = await request.json();
      return HttpResponse.json({
        config: { ...savedConfig, ...(sent as object), updatedAt: '2026-12-10T11:00:00.000Z' },
        channels,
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

  await user.click(screen.getByRole('button', { name: 'Канал' }));
  expect(screen.getByRole('option', { name: '# random' })).toBeInTheDocument();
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
  let sent: { questions?: unknown; enabled?: unknown } = {};
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, channels, canManage: true })),
    http.put(url, async ({ request }) => {
      sent = (await request.json()) as typeof sent;
      return HttpResponse.json({ config: savedConfig, channels, canManage: true });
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
  const put = vi.fn();
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, channels, canManage: true })),
    http.put(url, () => {
      put();
      return HttpResponse.json({ config: savedConfig, channels, canManage: true });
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
  server.use(
    http.get(url, () =>
      HttpResponse.json({
        config: { ...savedConfig, localTime: '02:30', tz: 'Europe/Berlin' },
        channels,
        canManage: true,
      }),
    ),
  );
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByText(/С 01:00 до 03:00 переводят часы/)).toBeInTheDocument();
});

it('does not warn about daylight saving in a zone that never moves its clocks', async () => {
  server.use(
    http.get(url, () =>
      HttpResponse.json({
        config: { ...savedConfig, localTime: '02:30', tz: 'UTC' },
        channels,
        canManage: true,
      }),
    ),
  );
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByRole('heading', { name: 'Стендап' })).toBeInTheDocument();
  expect(screen.queryByText(/переводят часы/)).not.toBeInTheDocument();
});

it('shows the settings read-only to a member without the admin role', async () => {
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, channels, canManage: false })),
  );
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
  let status = 400;
  server.use(
    http.get(url, () =>
      HttpResponse.json({ config: savedConfig, channels, canManage: status !== 403 }),
    ),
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
  // The settings stay on screen, read-only, under the refusal.
  expect(screen.getByDisplayValue('Что сделал?')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Сохранить' })).not.toBeInTheDocument();
});

it('speaks English in English', async () => {
  server.use(http.get(url, () => HttpResponse.json({ config: null, channels, canManage: true })));
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />);

  expect(await screen.findByRole('heading', { name: 'Standup' })).toBeInTheDocument();
  expect(screen.getByDisplayValue('What did you do?')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Sun' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Mon' })).toBeChecked();
});

it('names an archived standup channel and asks for another', async () => {
  server.use(
    http.get(url, () =>
      HttpResponse.json({
        config: savedConfig,
        channels: [
          { id: daily, name: 'daily', archivedAt: '2026-12-10T09:00:00.000Z' },
          { id: random, name: 'random', archivedAt: null },
        ],
        canManage: true,
      }),
    ),
  );
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByRole('button', { name: 'Канал' })).toHaveTextContent(
    '# daily (в архиве)',
  );
  expect(screen.getByText(/Канал стендапа в архиве/)).toBeInTheDocument();
});

it('shows a server refusal of the time zone next to the field', async () => {
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, channels, canManage: true })),
    http.put(url, () =>
      HttpResponse.json(
        {
          statusCode: 400,
          code: 'validation.failed',
          message: 'Validation failed',
          issues: [
            {
              path: 'tz',
              code: 'user.time_zone_invalid',
              message: 'Expected an IANA time zone like Europe/Berlin',
            },
          ],
        },
        { status: 400 },
      ),
    ),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Выберите часовой пояс из списка.')).toBeInTheDocument();
  expect(screen.queryByText('Не удалось сохранить настройки стендапа')).not.toBeInTheDocument();
});

it('locks the fields while a save is in flight, so nothing typed meanwhile is lost', async () => {
  let release: () => void = () => undefined;
  server.use(
    http.get(url, () => HttpResponse.json({ config: savedConfig, channels, canManage: true })),
    http.put(url, async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return HttpResponse.json({
        config: { ...savedConfig, updatedAt: '2026-12-10T12:00:00.000Z' },
        channels,
        canManage: true,
      });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  await waitFor(() => {
    expect(screen.getByDisplayValue('Что сделал?')).toBeDisabled();
  });
  release();
  await waitFor(() => {
    expect(screen.getByDisplayValue('Что сделал?')).toBeEnabled();
  });
});

it.each([
  [503, true],
  [403, false],
  [404, false],
])('keeps the typed question after a later %i only if access is not lost', async (status, kept) => {
  let fail = false;
  server.use(
    http.get(url, () =>
      fail
        ? HttpResponse.json({ statusCode: status, message: 'no' }, { status })
        : HttpResponse.json({ config: savedConfig, channels, canManage: true }),
    ),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });
  await screen.findByRole('heading', { name: 'Стендап' });
  const question = questionInputs()[0]!;
  await user.type(question, ' черновик');

  fail = true;
  await act(async () => {
    await queryClient.invalidateQueries();
    // The screen follows the answer by a timer tick.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  if (kept) {
    expect(question).toBeInTheDocument();
    expect(question).toHaveValue('Что сделал? черновик');
  } else {
    await waitFor(() => {
      expect(question).not.toBeInTheDocument();
    });
  }
});

it('stays closed after a refusal through a 5xx until a read succeeds (UL-845)', async () => {
  let status = 200;
  server.use(
    http.get(url, () =>
      status === 200
        ? HttpResponse.json({ config: savedConfig, channels, canManage: true })
        : HttpResponse.json({ statusCode: status, message: 'no' }, { status }),
    ),
  );
  const queryClient = createQueryClient({ retry: false });
  const stop = subscribeToChannelAccess(queryClient, { on: vi.fn(), off: vi.fn() } as never);
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
    queryClient,
  });
  await screen.findByRole('heading', { name: 'Стендап' });
  const readAs = async (next: number) => {
    status = next;
    await act(async () => {
      await queryClient.invalidateQueries();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };

  await readAs(404);
  expect(screen.queryByRole('group', { name: 'Вопросы' })).not.toBeInTheDocument();
  await readAs(500);
  expect(screen.queryByRole('group', { name: 'Вопросы' })).not.toBeInTheDocument();
  await readAs(200);
  expect(screen.getByRole('group', { name: 'Вопросы' })).toBeInTheDocument();
  stop();
});

const hiddenConfig = { ...savedConfig, channelId: null };
const publicOnly = [channels[1]!];
const channelField = () => screen.getByRole('button', { name: 'Канал' });

it('asks an admin who may not know the standup channel for another one (UL-856)', async () => {
  const sent: unknown[] = [];
  server.use(
    http.get(url, () =>
      HttpResponse.json({ config: hiddenConfig, channels: publicOnly, canManage: true }),
    ),
    http.put(url, async ({ request }) => {
      sent.push(await request.json());
      return HttpResponse.json({
        config: { ...savedConfig, channelId: random, updatedAt: '2026-12-10T11:00:00.000Z' },
        channels: publicOnly,
        canManage: true,
      });
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  expect(await screen.findByText(/Канал стендапа скрыт от вас/)).toBeInTheDocument();
  expect(channelField()).toHaveTextContent('Выберите канал');

  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => {
    expect(channelField()).toBeInvalid();
  });
  expect(sent).toEqual([]);

  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# random' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Настройки стендапа сохранены')).toBeInTheDocument();
  expect(sent).toMatchObject([{ channelId: random }]);
  expect(screen.queryByText(/Канал стендапа скрыт от вас/)).not.toBeInTheDocument();
});

it('tells a member that the standup channel is hidden, and nothing more', async () => {
  server.use(
    http.get(url, () =>
      HttpResponse.json({ config: hiddenConfig, channels: publicOnly, canManage: false }),
    ),
  );
  renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await screen.findByRole('heading', { name: 'Стендап' });
  expect(channelField()).toBeDisabled();
  expect(channelField()).toHaveTextContent('Скрыт от вас');
  // Choosing another channel is for the admins.
  expect(screen.queryByText(/Выберите другой канал/)).not.toBeInTheDocument();
});

it('lets go of the channel once a later read hides it, and keeps the typed question', async () => {
  let hidden = false;
  server.use(
    http.get(url, () =>
      HttpResponse.json(
        hidden
          ? { config: hiddenConfig, channels: publicOnly, canManage: true }
          : { config: savedConfig, channels, canManage: true },
      ),
    ),
  );
  const user = userEvent.setup();
  const { queryClient, container } = renderWithApi(
    <StandupSettings workspaceSlug={slug} projectKey={key} />,
    { locale: 'ru' },
  );
  await screen.findByRole('heading', { name: 'Стендап' });
  await user.type(questionInputs()[0]!, ' черновик');
  expect(channelField()).toHaveTextContent('# daily');

  hidden = true;
  await act(() => queryClient.invalidateQueries());

  await waitFor(() => {
    expect(channelField()).toHaveTextContent('Выберите канал');
  });
  expect(container.innerHTML).not.toContain(daily);
  expect(container.innerHTML).not.toContain('# daily');
  expect(questionInputs()[0]).toHaveValue('Что сделал? черновик');
});

it('keeps the channel the admin has just chosen when a later read hides the saved one', async () => {
  let hidden = false;
  server.use(
    http.get(url, () =>
      HttpResponse.json(
        hidden
          ? { config: hiddenConfig, channels: publicOnly, canManage: true }
          : { config: savedConfig, channels, canManage: true },
      ),
    ),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });
  await screen.findByRole('heading', { name: 'Стендап' });
  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# random' }));

  hidden = true;
  await act(() => queryClient.invalidateQueries());

  expect(await screen.findByText(/Канал стендапа скрыт от вас/)).toBeInTheDocument();
  expect(channelField()).toHaveTextContent('# random');
});

it.each([
  ['a saved standup', savedConfig],
  ['a new standup', null],
])('empties an unsaved choice that left the list, %s', async (_name, config) => {
  let gone = false;
  const put = vi.fn();
  server.use(
    http.get(url, () =>
      HttpResponse.json({
        config,
        channels: gone ? [channels[0]] : channels,
        canManage: true,
      }),
    ),
    http.put(url, () => {
      put();
      return HttpResponse.json({ config: savedConfig, channels, canManage: true });
    }),
  );
  const user = userEvent.setup();
  const { queryClient, container } = renderWithApi(
    <StandupSettings workspaceSlug={slug} projectKey={key} />,
    { locale: 'ru' },
  );
  await screen.findByRole('heading', { name: 'Стендап' });
  await user.type(questionInputs()[0]!, ' черновик');
  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# random' }));

  gone = true;
  await act(() => queryClient.invalidateQueries());

  expect(await screen.findByText(/Выбранный канал больше недоступен/)).toBeInTheDocument();
  expect(channelField()).toHaveTextContent('Выберите канал');
  expect(container.innerHTML).not.toContain(random);
  expect(questionInputs()[0]).toHaveValue('Что сделал? черновик');

  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => {
    expect(channelField()).toBeInvalid();
  });
  expect(put).not.toHaveBeenCalled();

  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# daily' }));
  expect(screen.queryByText(/Выбранный канал больше недоступен/)).not.toBeInTheDocument();
});

it('leaves the field empty after an unsaved choice is lost, until the admin chooses again', async () => {
  const [a, b] = channels;
  const third = { id: '019a8f00-0000-7000-8000-000000000103', name: 'third', archivedAt: null };
  let answer: unknown = { config: hiddenConfig, channels: [b, third], canManage: true };
  const put = vi.fn();
  server.use(
    http.get(url, () => HttpResponse.json(answer as object)),
    http.put(url, async ({ request }) => {
      put(await request.json());
      return HttpResponse.json({
        config: { ...savedConfig, channelId: third.id, updatedAt: '2026-12-10T11:00:00.000Z' },
        channels: [a, b, third],
        canManage: true,
      });
    }),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<StandupSettings workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });
  const reread = async (next: unknown) => {
    answer = next;
    await act(async () => {
      await queryClient.invalidateQueries();
      // The screen follows the answer by a timer tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  const expectEmpty = () => {
    expect(screen.getByText(/Выбранный канал больше недоступен/)).toBeInTheDocument();
    expect(channelField()).toHaveTextContent('Выберите канал');
  };
  await screen.findByRole('heading', { name: 'Стендап' });
  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# random' }));

  // The saved channel is shown now, the chosen one is gone: neither is put in for the admin.
  await reread({ config: savedConfig, channels: [a, third], canManage: true });
  expectEmpty();
  // Read once more with a change elsewhere in the list, then with the chosen channel back.
  await reread({ config: savedConfig, channels: [a], canManage: true });
  expectEmpty();
  await reread({ config: savedConfig, channels: [a, b, third], canManage: true });
  expectEmpty();
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => {
    expect(channelField()).toBeInvalid();
  });
  expect(put).not.toHaveBeenCalled();

  await user.click(channelField());
  await user.click(screen.getByRole('option', { name: '# third' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(await screen.findByText('Настройки стендапа сохранены')).toBeInTheDocument();
  expect(put).toHaveBeenCalledWith(expect.objectContaining({ channelId: third.id }));

  // The saved state starts over: a later read moves the field again.
  await reread({
    config: { ...hiddenConfig, updatedAt: '2026-12-10T11:00:00.000Z' },
    channels: [a, b],
    canManage: true,
  });
  expect(channelField()).toHaveTextContent('Выберите канал');
  expect(screen.getByText(/Канал стендапа скрыт от вас/)).toBeInTheDocument();
});
