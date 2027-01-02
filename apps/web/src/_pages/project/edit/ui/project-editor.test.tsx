import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it, vi } from 'vitest';
import { projectKeys, useProjects } from '@/entities/project';
import { subscribeToChannelAccess } from '@/entities/channel';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession, testRefreshOutage } from '@/shared/lib/testing';
import { ProjectEditor } from './project-editor';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

const slug = 'my-team';
const key = 'WEB';
const url = `/api/workspaces/${slug}/projects`;
const original = {
  id: '019a8f00-0000-7000-8000-000000000004',
  key,
  name: 'Сайт',
  description: 'Старое описание',
};

function ProjectList() {
  const projects = useProjects(slug);
  return <output>{projects.data?.[0]?.name}</output>;
}

it('blocks a direct visit when the server denies edit access', async () => {
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: false })),
  );
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });
  expect(await screen.findByText('Нет права редактировать проект')).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
});

it('updates both project queries after saving and returns to the project', async () => {
  let project = original;
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...project, canEditProject: true })),
    http.get(url, () => HttpResponse.json([project])),
    http.patch(`${url}/${key}`, async ({ request }) => {
      const body: unknown = await request.json();
      expect(body).toEqual({
        name: 'Новый сайт',
        description: '',
        expected: { name: [original.name], description: [original.description] },
      });
      project = { ...original, name: 'Новый сайт', description: '' };
      return HttpResponse.json(project);
    }),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(
    <>
      <ProjectList />
      <ProjectEditor workspaceSlug={slug} projectKey={key} />
    </>,
    { locale: 'ru' },
  );

  const name = await screen.findByRole('textbox', { name: 'Название' });
  expect(name).toHaveValue(original.name);
  await user.clear(name);
  await user.type(name, 'Новый сайт');
  await user.clear(screen.getByRole('textbox', { name: 'Описание' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  await waitFor(() => {
    expect(replace).toHaveBeenCalledExactlyOnceWith('/workspaces/my-team/projects/WEB');
  });
  expect(screen.getByText('Новый сайт')).toBeInTheDocument();
  expect(queryClient.getQueryData(projectKeys.detail(slug, key))).toEqual({
    ...project,
    canEditProject: true,
  });
});

it('shows Russian validation messages and sends nothing for an empty name', async () => {
  const patch = vi.fn();
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: true })),
    http.patch(`${url}/${key}`, () => {
      patch();
      return HttpResponse.json(original);
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  await user.clear(await screen.findByRole('textbox', { name: 'Название' }));
  await user.type(screen.getByRole('textbox', { name: 'Название' }), '   ');
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Введите название проекта')).toBeInTheDocument();
  expect(patch).not.toHaveBeenCalled();
});

it('refreshes the cached edit right when saving is forbidden', async () => {
  let canEditProject = true;
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject })),
    http.patch(`${url}/${key}`, () => {
      canEditProject = false;
      return HttpResponse.json(
        { statusCode: 403, message: 'Project update forbidden', error: 'Forbidden' },
        { status: 403 },
      );
    }),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });

  await user.type(await screen.findByRole('textbox', { name: 'Название' }), '!');
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  expect(await screen.findByText('Нет права редактировать проект')).toBeInTheDocument();
  await waitFor(() => {
    expect(queryClient.getQueryData(projectKeys.detail(slug, key))).toMatchObject({
      canEditProject: false,
    });
  });
});

it('keeps the typed text when the session cannot be refreshed, and saves it afterwards', async () => {
  startTestSession();
  const saved = vi.fn();
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: true })),
    http.patch(`${url}/${key}`, async ({ request }) => {
      saved(await request.json());
      return HttpResponse.json(original);
    }),
  );
  const user = userEvent.setup();
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });
  await user.type(await screen.findByRole('textbox', { name: 'Название' }), '!');

  const outage = testRefreshOutage();
  server.use(...outage.handlers);
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(await screen.findByText('Не удалось сохранить проект')).toBeInTheDocument();
  await act(outage.end);
  expect(screen.getByRole('textbox', { name: 'Название' })).toHaveValue('Сайт!');
  expect(saved).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  await waitFor(() => {
    expect(saved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Сайт!' }));
  });
});

it('clears a failed-save banner once a field is edited', async () => {
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: true })),
    http.patch(`${url}/${key}`, () =>
      HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
    ),
  );
  const user = userEvent.setup();
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, { locale: 'ru' });

  const name = await screen.findByRole('textbox', { name: 'Название' });
  await user.type(name, '?');
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));
  expect(await screen.findByText('Не удалось сохранить проект')).toBeInTheDocument();

  await user.type(name, '!');
  expect(screen.queryByText('Не удалось сохранить проект')).not.toBeInTheDocument();
});

it('returns to the project even if the refetch after saving takes the edit right away', async () => {
  replace.mockClear();
  let project = { ...original, canEditProject: true };
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json(project)),
    http.patch(`${url}/${key}`, () => {
      // Saved, and the role is lowered before the client refetches the project.
      project = { ...original, name: 'Новый сайт', canEditProject: false };
      return HttpResponse.json({ ...original, name: 'Новый сайт' });
    }),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });

  const name = await screen.findByRole('textbox', { name: 'Название' });
  await user.clear(name);
  await user.type(name, 'Новый сайт');
  await user.click(screen.getByRole('button', { name: 'Сохранить' }));

  await waitFor(() => {
    expect(replace).toHaveBeenCalledExactlyOnceWith('/workspaces/my-team/projects/WEB');
  });
  expect(queryClient.getQueryData(projectKeys.detail(slug, key))).toMatchObject({
    name: 'Новый сайт',
  });
});

it('speaks English in English, validation included', async () => {
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: true })),
  );
  const user = userEvent.setup();
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />);

  expect(await screen.findByRole('heading', { name: 'Edit project' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Key' })).toHaveValue(key);
  expect(screen.getByRole('link', { name: 'Cancel' })).toBeInTheDocument();
  await user.clear(screen.getByRole('textbox', { name: 'Name' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));

  expect(await screen.findByText('Enter a project name')).toBeInTheDocument();
});

it('says in English that the edit right is missing', async () => {
  server.use(
    http.get(`${url}/${key}`, () => HttpResponse.json({ ...original, canEditProject: false })),
  );
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />);
  expect(await screen.findByText('You can’t edit this project')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to project' })).toBeInTheDocument();
});

it.each([
  [503, true],
  [403, false],
  [404, false],
])('keeps the typed text after a later %i only if access is not lost', async (status, kept) => {
  let fail = false;
  server.use(
    http.get(`${url}/${key}`, () =>
      fail
        ? HttpResponse.json({ statusCode: status, message: 'no' }, { status })
        : HttpResponse.json({ ...original, canEditProject: true }),
    ),
  );
  const user = userEvent.setup();
  const { queryClient } = renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
  });
  const name = await screen.findByRole('textbox', { name: 'Название' });
  await user.type(name, ' черновик');

  fail = true;
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: projectKeys.detail(slug, key) });
    // The screen follows the answer by a timer tick.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  if (kept) {
    expect(name).toBeInTheDocument();
    expect(name).toHaveValue(`${original.name} черновик`);
  } else {
    await waitFor(() => {
      expect(name).not.toBeInTheDocument();
    });
  }
});

it('stays closed after a refusal through a 5xx until a read succeeds (UL-845)', async () => {
  let status = 200;
  server.use(
    http.get(`${url}/${key}`, () =>
      status === 200
        ? HttpResponse.json({ ...original, canEditProject: true })
        : HttpResponse.json({ statusCode: status, message: 'no' }, { status }),
    ),
  );
  const queryClient = createQueryClient({ retry: false });
  const stop = subscribeToChannelAccess(queryClient, { on: vi.fn(), off: vi.fn() } as never);
  renderWithApi(<ProjectEditor workspaceSlug={slug} projectKey={key} />, {
    locale: 'ru',
    queryClient,
  });
  await screen.findByRole('textbox', { name: 'Название' });
  const readAs = async (next: number) => {
    status = next;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: projectKeys.detail(slug, key) });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };

  await readAs(404);
  expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
  await readAs(500);
  expect(screen.queryByRole('textbox', { name: 'Название' })).not.toBeInTheDocument();
  await readAs(200);
  expect(screen.getByRole('textbox', { name: 'Название' })).toHaveValue(original.name);
  stop();
});
