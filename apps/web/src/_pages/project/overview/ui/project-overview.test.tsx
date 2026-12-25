import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectKeys } from '@/entities/project';
import { server } from '@/shared/api-mocks-node';
import { ensureSessionHandlers, sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ProjectOverview } from './project-overview';
import { ProjectOverviewPage } from './project-overview-page';

const SLUG = 'proj-view';
const KEY = 'WEB';

const notFoundMock = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});

vi.mock('next/navigation', () => ({
  notFound: () => notFoundMock(),
}));

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postProject(key: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, ...body }),
  });
}

async function seedWorkspace() {
  await postWorkspace({ name: 'Alpha Team', slug: SLUG });
}

// The mock map persists across tests: each case seeds its own key, a second POST under
// the same key is a 409 and would leave the previous description.
async function seedProject(key = KEY, description = 'Веб-клиент мессенджера') {
  await postProject(key, { name: 'Веб приложение', description });
}

const overview = (key = KEY) => <ProjectOverview workspaceSlug={SLUG} projectKey={key} />;

describe('ProjectOverview', () => {
  beforeEach(async () => {
    notFoundMock.mockClear();
    sessionStore.setState({ accessToken: undefined });
    await seedWorkspace();
  });

  it('shows a skeleton while the project loads', async () => {
    ensureSessionHandlers();
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json({
          id: 'p1',
          name: 'Веб приложение',
          key: KEY,
          description: '',
          canEditProject: false,
        });
      }),
    );

    renderWithApi(overview(), { locale: 'ru' });
    expect(screen.getByRole('status', { name: 'Загружаем проект' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Веб приложение' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Редактировать' })).not.toBeInTheDocument();
  });

  it.each([
    [503, true],
    [403, false],
    [404, false],
  ])('keeps the open menu after a later %i only if access is not lost', async (status, kept) => {
    ensureSessionHandlers();
    let fail = false;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}`, () =>
        fail
          ? HttpResponse.json({ statusCode: status, message: 'no' }, { status })
          : HttpResponse.json({
              id: 'p1',
              name: 'Веб приложение',
              key: KEY,
              description: '',
              canEditProject: false,
            }),
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(overview());
    await user.click(await screen.findByRole('button', { name: /: All \(default\)$/ }));
    const menu = screen.getByRole('menu');

    fail = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: projectKeys.detail(SLUG, KEY) });
      // The screen follows the answer by a timer tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    if (kept) {
      expect(menu).toBeInTheDocument();
    } else {
      await waitFor(() => {
        expect(menu).not.toBeInTheDocument();
      });
      expect(screen.queryByText('Веб приложение')).not.toBeInTheDocument();
    }
  });

  it('renders the name, workspace subtitle, key and description', async () => {
    ensureSessionHandlers();
    await seedProject(KEY);

    renderWithApi(overview(), { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Веб приложение' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Задачи' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks`,
    );
    expect(screen.getByRole('link', { name: 'Редактировать' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/edit`,
    );
    expect(await screen.findByText(`В пространстве Alpha Team · Ключ ${KEY}`)).toBeInTheDocument();
    expect(screen.getByText('Веб-клиент мессенджера')).toBeInTheDocument();
  });

  it('shows the muted placeholder when the description is empty', async () => {
    ensureSessionHandlers();
    await seedProject('NOD', '');

    renderWithApi(overview('NOD'), { locale: 'ru' });

    expect(await screen.findByText('Описания нет')).toBeInTheDocument();
  });

  it('offers a way back to the workspace on 404', async () => {
    ensureSessionHandlers();

    renderWithApi(overview('GONE'), { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Проект не найден' })).toBeInTheDocument();
    const back = screen.getByRole('link', { name: 'К пространству' });
    expect(back).toHaveAttribute('href', `/workspaces/${SLUG}`);
  });

  it('offers a retry on other errors', async () => {
    ensureSessionHandlers();
    const user = userEvent.setup();
    let fail = true;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}`, () =>
        fail
          ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })
          : HttpResponse.json({ id: 'p1', name: 'Веб приложение', key: KEY, description: '' }),
      ),
    );

    renderWithApi(overview(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить проект' }),
    ).toBeInTheDocument();

    fail = false;
    await user.click(screen.getByRole('button', { name: 'Повторить' }));

    expect(await screen.findByRole('heading', { name: 'Веб приложение' })).toBeInTheDocument();
  });
});

describe('ProjectOverviewPage', () => {
  beforeEach(() => {
    notFoundMock.mockClear();
  });

  it('calls notFound for a lowercase project key', async () => {
    await expect(
      ProjectOverviewPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: 'web' }),
      }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('calls notFound for a key that does not match the pattern', async () => {
    await expect(
      ProjectOverviewPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: '1WEB' }),
      }),
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('renders the overview for a valid key', async () => {
    const element = await ProjectOverviewPage({
      params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY }),
    });
    expect(notFoundMock).not.toHaveBeenCalled();
    expect(element.type).toBe(ProjectOverview);
  });
});

describe('ProjectOverview — in English', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await seedWorkspace();
  });

  it('renders the workspace and key line, the edit link and an empty description', async () => {
    ensureSessionHandlers();
    await seedProject('ENG', '');

    renderWithApi(overview('ENG'));

    expect(await screen.findByRole('heading', { name: 'Веб приложение' })).toBeInTheDocument();
    expect(await screen.findByText('In workspace Alpha Team · Key ENG')).toBeInTheDocument();
    expect(screen.getByText('No description')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit' })).toBeInTheDocument();
  });

  it('offers a way back on 404', async () => {
    ensureSessionHandlers();
    renderWithApi(overview('GONE'));

    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
    expect(
      screen.getByText('The project was deleted or the key in the address is wrong.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to workspace' })).toBeInTheDocument();
  });
});
