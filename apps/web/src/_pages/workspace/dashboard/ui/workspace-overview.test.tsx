import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PROJECT_REMOVED_EVENT } from '@app/contracts';
import { delay, HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { subscribeToChannelAccess } from '@/entities/channel';
import { getProjectListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceOverview } from './workspace-overview';

const SLUG = 'my-team';
const LIST_URL = '*/api/workspaces/:slug/projects';

const project = (key: string, name: string) => ({
  id: `019a8f00-0000-7000-8000-${key.padStart(12, '0')}`,
  key,
  name,
  description: '',
  canCreateChannel: false,
});
const web = project('WEB', 'Website');
const app = project('APP', 'Mobile app');

function mockWorkspace(role: 'OWNER' | 'ADMIN' | 'MEMBER', canCreateProject = role !== 'MEMBER') {
  server.use(
    http.get('*/api/workspaces/:slug', () =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000004',
        name: 'My team',
        slug: SLUG,
        role,
        canCreateProject,
      }),
    ),
  );
}

function mockProjects(...items: ReturnType<typeof project>[]) {
  server.use(http.get(LIST_URL, () => HttpResponse.json(items)));
}

const failure = (status: number) =>
  HttpResponse.json({ statusCode: status, message: 'no' }, { status });

const render = () => renderWithApi(<WorkspaceOverview workspaceSlug={SLUG} />);
const createLink = () => screen.queryByRole('link', { name: 'Create project' });
const inviteButton = () => screen.queryByRole('button', { name: 'Invite' });

describe('WorkspaceOverview', () => {
  it('shows the name, the address and a link to each project', async () => {
    mockWorkspace('OWNER');
    mockProjects(web, app);
    render();

    expect(await screen.findByRole('link', { name: /Website/ })).toHaveAttribute(
      'href',
      '/workspaces/my-team/projects/WEB',
    );
    expect(screen.getByRole('link', { name: /Mobile app.*APP/ })).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'My team' })).toBeVisible();
    expect(screen.getByText('Address: my-team')).toBeVisible();
    expect(await screen.findByRole('link', { name: 'Create project' })).toHaveAttribute(
      'href',
      '/workspaces/my-team/projects/create',
    );
    expect(await screen.findByRole('button', { name: 'Invite' })).toBeVisible();
  });

  it('offers the first project to one who may create it', async () => {
    mockWorkspace('ADMIN');
    mockProjects();
    render();

    expect(await screen.findByRole('link', { name: 'Create first project' })).toHaveAttribute(
      'href',
      '/workspaces/my-team/projects/create',
    );
    expect(screen.getByText('No projects yet')).toBeVisible();
  });

  it('tells a member without that right they are in no project, with no button', async () => {
    mockWorkspace('MEMBER');
    mockProjects();
    render();

    expect(await screen.findByText('You’re not in any project yet')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('decides no empty state and shows no invite before the rights are known', async () => {
    server.use(
      http.get('*/api/workspaces/:slug', async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    mockProjects();
    const { queryClient } = render();

    await vi.waitFor(() => {
      expect(queryClient.getQueryData(getProjectListQueryKey(SLUG))).toEqual([]);
    });
    expect(screen.getByRole('status', { name: 'Loading projects' })).toBeInTheDocument();
    expect(screen.queryByText('No projects yet')).not.toBeInTheDocument();
    expect(screen.queryByText('You’re not in any project yet')).not.toBeInTheDocument();
  });

  it('keeps the place of the create button while the rights are late', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('*/api/workspaces/:slug', async () => {
        await released;
        return HttpResponse.json({ name: 'My team', role: 'OWNER', canCreateProject: true });
      }),
    );
    mockProjects(web);
    render();

    await screen.findByRole('link', { name: /Website/ });
    const row = screen.getByRole('heading', { name: 'Projects' }).parentElement;
    expect(createLink()).not.toBeInTheDocument();
    expect(row).toHaveClass('min-h-10');
    release();
    expect(await screen.findByRole('link', { name: 'Create project' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Create project' }).parentElement).toBe(row);
  });

  it('shows the invite actions only under a list that has its height', async () => {
    mockWorkspace('OWNER');
    server.use(
      http.get(LIST_URL, async () => {
        await delay('infinite');
        return HttpResponse.json([]);
      }),
    );
    render();

    await screen.findByRole('heading', { level: 1, name: 'My team' });
    expect(inviteButton()).not.toBeInTheDocument();
  });

  it('retries the projects alone, under the header', async () => {
    mockWorkspace('OWNER');
    server.use(http.get(LIST_URL, () => failure(500)));
    render();

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Couldn’t load projects')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'My team' })).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Invite' })).toBeVisible();
    mockProjects(web);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('link', { name: /Website/ })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the loaded list when a refresh fails', async () => {
    mockWorkspace('OWNER');
    mockProjects(web);
    const { queryClient } = render();
    await screen.findByRole('link', { name: /Website/ });

    server.use(http.get(LIST_URL, () => failure(500)));
    await queryClient.invalidateQueries({ queryKey: getProjectListQueryKey(SLUG) });

    expect(queryClient.getQueryState(getProjectListQueryKey(SLUG))?.status).toBe('error');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole('link', { name: /Website/ })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([403, 404])(
    'hides a list refused with %i and asks for the workspace again',
    async (status) => {
      let workspaceReads = 0;
      mockWorkspace('OWNER');
      mockProjects(web);
      const { queryClient } = render();
      await screen.findByRole('link', { name: /Website/ });

      server.use(
        http.get('*/api/workspaces/:slug', () => {
          workspaceReads += 1;
          return failure(404);
        }),
        http.get(LIST_URL, () => failure(status)),
      );
      await queryClient.invalidateQueries({ queryKey: getProjectListQueryKey(SLUG) });

      await vi.waitFor(() => {
        expect(screen.queryByRole('link', { name: /Website/ })).not.toBeInTheDocument();
        expect(workspaceReads).toBe(1);
      });
    },
  );

  it('keeps a refused list away through a later failure', async () => {
    mockWorkspace('OWNER');
    mockProjects(web);
    const { queryClient } = render();
    await screen.findByRole('link', { name: /Website/ });
    const queryKey = getProjectListQueryKey(SLUG);

    for (const status of [404, 500]) {
      server.use(http.get(LIST_URL, () => failure(status)));
      await queryClient.invalidateQueries({ queryKey });
    }

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('link', { name: /Website/ })).not.toBeInTheDocument();
  });

  it('drops a project the reader has lost', async () => {
    mockWorkspace('MEMBER');
    mockProjects(web, app);
    const handlers = new Map<string, (payload: unknown) => void>();
    const { queryClient } = render();
    const stop = subscribeToChannelAccess(queryClient, {
      connected: false,
      on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
      off: () => undefined,
    } as never);
    await screen.findByRole('link', { name: /Website/ });

    mockProjects(app);
    handlers.get(PROJECT_REMOVED_EVENT)?.({
      workspaceSlug: SLUG,
      projectKey: 'WEB',
    });

    await vi.waitFor(() => {
      expect(screen.queryByRole('link', { name: /Website/ })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /Mobile app/ })).toBeVisible();
    stop();
  });

  it('keeps a long name in one line, with the whole of it in the title', async () => {
    const name = 'n'.repeat(80);
    mockWorkspace('MEMBER');
    mockProjects(project('LONG', name));
    render();

    expect(await screen.findByTitle(name)).toHaveClass('truncate');
  });
});
