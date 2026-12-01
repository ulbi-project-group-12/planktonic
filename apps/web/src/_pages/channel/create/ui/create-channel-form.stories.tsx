import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http, type HttpResponseResolver } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { CreateChannelForm } from './create-channel-form';

const meta = {
  title: 'pages/CreateChannelForm',
  component: CreateChannelForm,
  args: { workspaceSlug: 'alpha-team', projectKey: 'WEB' },
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: '/workspaces/alpha-team/projects/WEB/channels/create',
        segments: [
          ['workspaceSlug', 'alpha-team'],
          ['projectKey', 'WEB'],
        ],
      },
    },
  },
  decorators: [
    // The same card + page backdrop ChannelCreatePage gives the form.
    (Story) => (
      <main className="flex min-h-svh w-full flex-col items-center justify-center bg-app p-4">
        <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
          <Story />
        </div>
      </main>
    ),
  ],
} satisfies Meta<typeof CreateChannelForm>;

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

const projectHandler = (canCreateChannel: boolean) =>
  http.get('*/api/workspaces/alpha-team/projects/WEB', () =>
    HttpResponse.json({
      id: 'p-web',
      name: 'Веб приложение',
      key: 'WEB',
      description: '',
      canCreateChannel,
    }),
  );

const createHandler = (resolver: HttpResponseResolver) =>
  http.post('*/api/workspaces/:slug/projects/:key/channels', resolver);

export const Default: Story = {
  loaders: withApiMocks(
    projectHandler(true),
    createHandler(async ({ request }) => {
      const body = (await request.json()) as {
        name: string;
        description?: string;
        type?: 'PUBLIC' | 'PRIVATE';
      };
      return HttpResponse.json(
        {
          id: '019ab3c0-0000-7000-8000-000000000001',
          name: body.name,
          description: body.description ?? '',
          type: body.type ?? 'PUBLIC',
        },
        { status: 201 },
      );
    }),
  ),
};

export const NoCreateRight: Story = {
  loaders: withApiMocks(projectHandler(false)),
};

export const NameTaken: Story = {
  loaders: withApiMocks(
    projectHandler(true),
    createHandler(() =>
      HttpResponse.json(
        {
          statusCode: 409,
          message: 'Channel name is already taken',
          error: 'Conflict',
          issues: [{ path: 'name', message: 'This name is already taken' }],
        },
        { status: 409 },
      ),
    ),
  ),
};

export const Forbidden: Story = {
  loaders: withApiMocks(
    projectHandler(true),
    createHandler(() =>
      HttpResponse.json(
        { statusCode: 403, message: 'Channel creation forbidden', error: 'Forbidden' },
        { status: 403 },
      ),
    ),
  ),
};

export const ServerError: Story = {
  loaders: withApiMocks(
    projectHandler(true),
    createHandler(() => HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 })),
  ),
};

/** The form in Russian, whatever the toolbar says. */
export const DefaultRussian: Story = { globals: { locale: 'ru' }, loaders: Default.loaders };
