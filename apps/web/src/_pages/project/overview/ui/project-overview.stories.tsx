import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, delay, http } from 'msw';
import type { RequestHandler } from 'msw';
import { screen, userEvent } from 'storybook/test';
import { startApiMocks } from '@/shared/api-mocks';
import { ProjectOverview } from './project-overview';

const meta = {
  title: 'pages/ProjectOverview',
  component: ProjectOverview,
  args: { workspaceSlug: 'alpha-team', projectKey: 'WEB' },
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: '/workspaces/alpha-team/projects/WEB',
        segments: [
          ['workspaceSlug', 'alpha-team'],
          ['projectKey', 'WEB'],
        ],
      },
    },
  },
} satisfies Meta<typeof ProjectOverview>;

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

const workspaceDetailsHandler = http.get('*/api/workspaces/alpha-team', () =>
  HttpResponse.json({
    id: 'ws-alpha',
    name: 'Alpha Team',
    slug: 'alpha-team',
    role: 'OWNER',
    canCreateProject: true,
  }),
);

const projectHandler = (project: {
  id: string;
  name: string;
  key: string;
  description: string;
  canReadTasks: boolean;
}) => http.get('*/api/workspaces/alpha-team/projects/WEB', () => HttpResponse.json(project));

const webProject = {
  id: 'p1',
  name: 'Веб приложение',
  key: 'WEB',
  description: 'Веб-клиент мессенджера: каналы, задачи и канбан.',
  canCreateChannel: true,
  canEditProject: true,
  memberRole: 'ADMIN',
  canManageMembers: true,
  canReadTasks: true,
  canLeaveProject: true,
};

const projectMembersHandler = http.get('*/api/workspaces/alpha-team/projects/WEB/members', () =>
  HttpResponse.json([
    {
      userId: '019a8f00-0000-7000-8000-000000000001',
      name: 'Ada Lovelace',
      avatarUrl: null,
      role: 'ADMIN',
    },
    {
      userId: '019a8f00-0000-7000-8000-000000000002',
      name: 'Grace Hopper',
      avatarUrl: null,
      role: 'MEMBER',
    },
  ]),
);

export const Default: Story = {
  loaders: withApiMocks(workspaceDetailsHandler, projectHandler(webProject), projectMembersHandler),
};

export const NoDescription: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    projectHandler({ ...webProject, description: '' }),
    projectMembersHandler,
  ),
};

/** Tasks link hidden when canReadTasks is false; the members link still works. */
export const WithoutTasksAccess: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    projectHandler({ ...webProject, canReadTasks: false }),
    projectMembersHandler,
  ),
};

export const Loading: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get('*/api/workspaces/alpha-team/projects/WEB', async () => {
      await delay('infinite');
    }),
  ),
};

export const NotFound: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get('*/api/workspaces/alpha-team/projects/WEB', () =>
      HttpResponse.json(
        { statusCode: 404, message: 'Project not found', error: 'Not Found' },
        { status: 404 },
      ),
    ),
  ),
};

export const ServerError: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get('*/api/workspaces/alpha-team/projects/WEB', () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
};

/** The project page in Russian, whatever the toolbar says. */
export const DefaultRussian: Story = { globals: { locale: 'ru' }, loaders: Default.loaders };

const levelFails = http.get('*/api/workspaces/alpha-team/projects/WEB/notification-level', () =>
  HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
);

export const NotificationLevelFailed: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    projectHandler(webProject),
    projectMembersHandler,
    levelFails,
  ),
};

export const NotificationLevelOpen: Story = {
  loaders: Default.loaders,
  play: async () => {
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', {
        name: /(Notifications from the project’s channels|Уведомления каналов проекта):/,
      }),
    );
  },
};
