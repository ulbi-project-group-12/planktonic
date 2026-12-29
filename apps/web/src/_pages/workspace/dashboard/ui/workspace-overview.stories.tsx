import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { delay, http, HttpResponse, type RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { WorkspaceOverview } from './workspace-overview';

const SLUG = 'alpha-team';
const LIST_URL = `*/api/workspaces/${SLUG}/projects`;

const meta = {
  title: 'pages/WorkspaceOverview',
  component: WorkspaceOverview,
  parameters: { nextjs: { appDirectory: true }, layout: 'fullscreen' },
  args: { workspaceSlug: SLUG },
} satisfies Meta<typeof WorkspaceOverview>;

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

const workspace = (role: 'OWNER' | 'MEMBER', name = 'Alpha Team') =>
  http.get(`*/api/workspaces/${SLUG}`, () =>
    HttpResponse.json({
      id: '019a8f00-0000-7000-8000-000000000010',
      name,
      slug: SLUG,
      role,
      canCreateProject: role === 'OWNER',
    }),
  );

const projects = (...names: [key: string, name: string][]) =>
  http.get(LIST_URL, () =>
    HttpResponse.json(
      names.map(([key, name], index) => ({
        id: `019a8f00-0000-7000-8000-${String(index).padStart(12, '0')}`,
        key,
        name,
        description: '',
        canCreateChannel: false,
      })),
    ),
  );

export const Projects: Story = {
  loaders: withApiMocks(
    workspace('OWNER'),
    projects(
      ['WEB', 'Website'],
      ['APP', 'Mobile app'],
      ['LONG', 'Averyveryveryverylongprojectnamewithoutasinglespaceatalltocheckhowitiscut'],
    ),
  ),
};

export const LongWorkspaceName: Story = {
  loaders: withApiMocks(
    workspace('OWNER', 'Averyveryveryverylongworkspacenamewithoutasinglespaceatall of the team'),
    projects(['WEB', 'Website']),
  ),
};

export const NoProjectsYet: Story = {
  loaders: withApiMocks(workspace('OWNER'), projects()),
};

export const NotInAnyProject: Story = {
  loaders: withApiMocks(workspace('MEMBER'), projects()),
};

export const Loading: Story = {
  loaders: withApiMocks(
    workspace('OWNER'),
    http.get(LIST_URL, async () => {
      await delay('infinite');
      return HttpResponse.json([]);
    }),
  ),
};

export const LoadFailed: Story = {
  loaders: withApiMocks(
    workspace('OWNER'),
    http.get(LIST_URL, () => HttpResponse.json({}, { status: 500 })),
  ),
};
