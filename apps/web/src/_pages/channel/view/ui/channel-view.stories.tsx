import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, delay, http } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { ChannelView } from './channel-view';

const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

const meta = {
  title: 'pages/ChannelView',
  component: ChannelView,
  args: { workspaceSlug: 'alpha-team', channelId: CHANNEL_ID },
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: `/workspaces/alpha-team/channels/${CHANNEL_ID}`,
        segments: [
          ['workspaceSlug', 'alpha-team'],
          ['channelId', CHANNEL_ID],
        ],
      },
    },
  },
} satisfies Meta<typeof ChannelView>;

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

const channelUrl = `*/api/workspaces/alpha-team/channels/${CHANNEL_ID}`;

export const Default: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'общий',
        description: 'Общие обсуждения команды: новости, вопросы, объявления.',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: true,
      }),
    ),
  ),
};

export const Loading: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, async () => {
      await delay('infinite');
      return HttpResponse.json({});
    }),
  ),
};

export const NotFoundOrNoAccess: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json(
        { statusCode: 404, message: 'Channel not found', error: 'Not Found' },
        { status: 404 },
      ),
    ),
  ),
};

export const ServerError: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
};

export const Archived: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler,
    http.get(channelUrl, () =>
      HttpResponse.json({
        id: CHANNEL_ID,
        name: 'общий',
        description: 'Архивный канал.',
        type: 'PUBLIC',
        archivedAt: '2026-11-30T12:00:00.000Z',
        canManageChannel: false,
      }),
    ),
  ),
};
