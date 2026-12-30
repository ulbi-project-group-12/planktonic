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
  description: string;
  canCreateChannel: boolean;
}

const projectListHandler = (items: ProjectStub[]) =>
  http.get('*/api/workspaces/:slug/projects', () => HttpResponse.json(items));

interface ChannelStub {
  id: string;
  name: string;
  description: string;
  type: 'PUBLIC' | 'PRIVATE';
  archivedAt: null;
}

const channelListHandler = (key: string, items: ChannelStub[]) =>
  http.get(`*/api/workspaces/:slug/projects/${key}/channels`, () => HttpResponse.json(items));

const GENERAL_CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e01';

const webChannels: ChannelStub[] = [
  { id: GENERAL_CHANNEL_ID, name: 'general', description: '', type: 'PUBLIC', archivedAt: null },
  {
    id: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e02',
    name: 'releases',
    description: '',
    type: 'PRIVATE',
    archivedAt: null,
  },
];

/** A channel list per story project: WEB has two channels, MOB none. */
const channelHandlers = [
  channelListHandler('WEB', webChannels),
  channelListHandler('MOB', []),
  http.get('*/api/workspaces/:slug/direct-messages', () => HttpResponse.json([])),
];

/** The create right comes from the workspace details, not the project list (UL-146). */
const workspaceDetailsHandler = (canCreateProject: boolean) =>
  http.get('*/api/workspaces/:slug', ({ params }) =>
    HttpResponse.json({
      id: 'ws-alpha',
      name: 'Alpha Team',
      slug: params.slug,
      role: canCreateProject ? 'OWNER' : 'MEMBER',
      canCreateProject,
    }),
  );

const projects: ProjectStub[] = [
  { id: 'p1', name: 'Web app', key: 'WEB', description: '', canCreateChannel: true },
  { id: 'p2', name: 'Mobile app', key: 'MOB', description: '', canCreateChannel: true },
];

/** The sidebar shows the projects section only inside a workspace route. */
const inWorkspace = (pathname = '/workspaces/alpha-team'): NonNullable<Story['parameters']> => ({
  nextjs: {
    appDirectory: true,
    navigation: { pathname, segments: [['workspaceSlug', 'alpha-team']] },
  },
});

export const Default: Story = {
  loaders: withApiMocks(workspaceListHandler),
  // Outside a workspace route, but still inside the app router: without parameters.nextjs the
  // real useParams() has no context and returns null.
  parameters: { nextjs: { appDirectory: true, navigation: { pathname: '/' } } },
};

export const WithCurrentWorkspace: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler(projects),
    ...channelHandlers,
  ),
  parameters: inWorkspace(),
};

export const WithProjects: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler(projects),
    ...channelHandlers,
  ),
  parameters: inWorkspace(),
};

export const ActiveProject: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler(projects),
    ...channelHandlers,
  ),
  parameters: inWorkspace('/workspaces/alpha-team/projects/WEB'),
};

export const ActiveChannel: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler(projects),
    ...channelHandlers,
    http.get('*/api/workspaces/:slug/group-conversations', () => HttpResponse.json([])),
  ),
  parameters: inWorkspace(`/workspaces/alpha-team/channels/${GENERAL_CHANNEL_ID}`),
};

const GROUP_CONVERSATION_ID = '019a8f00-0000-7000-8000-000000000301';

export const GroupConversations: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler(projects),
    ...channelHandlers,
    http.get('*/api/workspaces/alpha-team/group-conversations', () =>
      HttpResponse.json([
        {
          channelId: GROUP_CONVERSATION_ID,
          participants: [
            { userId: '019a8f00-0000-7000-8000-000000000302', name: 'Мария', active: true },
            { userId: '019a8f00-0000-7000-8000-000000000303', name: 'Дмитрий', active: true },
          ],
        },
      ]),
    ),
  ),
  parameters: inWorkspace(`/workspaces/alpha-team/channels/${GROUP_CONVERSATION_ID}`),
};

export const GroupCreation: Story = {
  loaders: [
    async () => {
      await startApiMocks({
        workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
        handlers: [
          workspaceListHandler,
          workspaceDetailsHandler(true),
          projectListHandler(projects),
          ...channelHandlers,
        ],
      });
      const workspace = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'alpha-team', name: 'Alpha Team' }),
      });
      if (!workspace.ok && workspace.status !== 409) {
        throw new Error('Could not prepare the mock workspace');
      }
      return {};
    },
  ],
  parameters: inWorkspace(),
};

export const EmptyProjects: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    projectListHandler([]),
  ),
  parameters: inWorkspace(),
};

/** A MEMBER not yet added to any project: the caption says so instead of "no projects yet". */
export const EmptyProjectsNoCreateRight: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(false),
    projectListHandler([]),
  ),
  parameters: inWorkspace(),
};

export const NoCreateRight: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(false),
    projectListHandler(projects),
    ...channelHandlers,
  ),
  parameters: inWorkspace(),
};

export const ProjectsError: Story = {
  loaders: withApiMocks(
    workspaceListHandler,
    workspaceDetailsHandler(true),
    http.get('*/api/workspaces/:slug/projects', () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
  parameters: inWorkspace(),
};
