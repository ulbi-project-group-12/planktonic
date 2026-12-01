import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { HttpResponse, http } from 'msw';
import type { RequestHandler } from 'msw';
import { startApiMocks } from '@/shared/api-mocks';
import { CreateProjectForm } from './create-project-form';

const meta = {
  title: 'pages/CreateProjectForm',
  component: CreateProjectForm,
  args: { workspaceSlug: 'alpha-team' },
  parameters: {
    layout: 'fullscreen',
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: '/workspaces/alpha-team/projects/create',
        segments: [['workspaceSlug', 'alpha-team']],
      },
    },
  },
  decorators: [
    // The same card + page backdrop ProjectCreatePage gives the form, so the story matches
    // screen.proj.create: a centred 520px surface card on the app background.
    (Story) => (
      <main className="flex min-h-svh w-full flex-col items-center justify-center bg-app p-4">
        <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
          <Story />
        </div>
      </main>
    ),
  ],
} satisfies Meta<typeof CreateProjectForm>;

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

const workspaceDetailsHandler = (canCreateProject: boolean) =>
  http.get('*/api/workspaces/alpha-team', () =>
    HttpResponse.json({
      id: 'ws-alpha',
      name: 'Alpha Team',
      slug: 'alpha-team',
      role: canCreateProject ? 'OWNER' : 'MEMBER',
      canCreateProject,
    }),
  );

export const Default: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler(true),
    // The base mock knows no `alpha-team` on an empty localStorage and would answer 404:
    // the story's own create succeeds whatever the browser has stored.
    http.post('*/api/workspaces/:slug/projects', async ({ request }) => {
      const body = (await request.json()) as { name: string; key: string; description?: string };
      return HttpResponse.json(
        {
          id: '019ab3c0-0000-7000-8000-000000000001',
          name: body.name,
          key: body.key,
          description: body.description ?? '',
        },
        { status: 201 },
      );
    }),
  ),
};

export const NoCreateRight: Story = {
  loaders: withApiMocks(workspaceDetailsHandler(false)),
};

export const KeyTaken: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler(true),
    http.post('*/api/workspaces/:slug/projects', () =>
      HttpResponse.json(
        {
          statusCode: 409,
          message: 'Project key is already taken',
          error: 'Conflict',
          issues: [{ path: 'key', message: 'This key is already taken' }],
        },
        { status: 409 },
      ),
    ),
  ),
};

export const Forbidden: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler(true),
    http.post('*/api/workspaces/:slug/projects', () =>
      HttpResponse.json(
        { statusCode: 403, message: 'Project creation forbidden', error: 'Forbidden' },
        { status: 403 },
      ),
    ),
  ),
};

export const ServerError: Story = {
  loaders: withApiMocks(
    workspaceDetailsHandler(true),
    http.post('*/api/workspaces/:slug/projects', () =>
      HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
    ),
  ),
};

/** The form in Russian, whatever the toolbar says. */
export const DefaultRussian: Story = { globals: { locale: 'ru' }, loaders: Default.loaders };
