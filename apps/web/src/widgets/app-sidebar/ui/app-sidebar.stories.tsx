import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { AppSidebar } from './app-sidebar';

const meta = {
  title: 'widgets/AppSidebar',
  component: AppSidebar,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof AppSidebar>;

export default meta;
type Story = StoryObj<typeof meta>;

const withApiMocks = (...handlers: RequestHandler[]): NonNullable<Story['loaders']> => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers,
    });
    return {};
  },
];

const workspaces = [
  { id: '1', name: 'Alpha Team', slug: 'alpha-team' },
  { id: '2', name: 'Beta Crew', slug: 'beta-crew' },
];

const workspaceListHandler = http.get('*/api/workspaces', ({ request }) => {
  const url = new URL(request.url);
  const q = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
  return HttpResponse.json(
    workspaces.filter(
      (workspace) =>
        workspace.name.toLowerCase().includes(q) || workspace.slug.toLowerCase().includes(q),
    ),
  );
});

interface ProjectStub {
  id: string;
  name: string;
  key: string;
  description: string | null;
}

const projectListHandler = (items: ProjectStub[], canCreate = true) =>
  http.get('*/api/workspaces/:slug/projects', () => HttpResponse.json({ items, canCreate }));

const projects: ProjectStub[] = [
  { id: 'p1', name: 'Веб-приложение', key: 'WEB', description: null },
  { id: 'p2', name: 'Мобильное приложение', key: 'MOB', description: null },
];

/** The sidebar shows the projects section only inside a workspace route. */
const inWorkspace = (pathname = '/workspaces/alpha-team'): NonNullable<Story['parameters']> => ({
  nextjs: {
    appDirectory: true,
    navigation: { pathname, segments: { workspaceSlug: 'alpha-team' } },
  },
});

export const Default: Story = {
  loaders: withApiMocks(workspaceListHandler),
};

export const WithCurrentWorkspace: Story = {
  loaders: withApiMocks(workspaceListHandler),
  parameters: inWorkspace(),
};

export const WithProjects: Story = {
  loaders: withApiMocks(workspaceListHandler, projectListHandler(projects)),
  parameters: inWorkspace(),
};

export const ActiveProject: Story = {
  loaders: withApiMocks(workspaceListHandler, projectListHandler(projects)),
  parameters: inWorkspace('/workspaces/alpha-team/projects/WEB'),
};

export const EmptyProjects: Story = {
  loaders: withApiMocks(workspaceListHandler, projectListHandler([])),
  parameters: inWorkspace(),
};

export const NoCreateRight: Story = {
  loaders: withApiMocks(workspaceListHandler, projectListHandler(projects, false)),
  parameters: inWorkspace(),
};

export const ProjectsError: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    http.get('*/api/workspaces/:slug/projects', () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
  parameters: inWorkspace(),
};
