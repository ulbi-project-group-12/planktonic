import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { http, HttpResponse, type RequestHandler } from 'msw';
import { Sparkles } from 'lucide-react';
import { startApiMocks } from '@/shared/api-mocks';
import { Button } from '@/shared/ui';
import { AppHeader } from './app-header';

const meta = {
  title: 'widgets/AppHeader',
  component: AppHeader,
  parameters: {
    layout: 'fullscreen',
    // CompactWorkspaceSwitcher reads the slug via useParams(): no router context → null params.
    nextjs: {
      appDirectory: true,
      navigation: {
        pathname: '/workspaces/alpha-team',
        segments: [['workspaceSlug', 'alpha-team']],
      },
    },
  },
} satisfies Meta<typeof AppHeader>;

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

export const Default: Story = {
  loaders: withApiMocks(),
};

/** Inside a workspace the shell adds the AI panel's button; a widget may not import another. */
export const WithAiButton: Story = {
  loaders: withApiMocks(),
  args: {
    aiPanel: (
      <Button variant="secondary" size="icon" aria-label="AI assistant">
        <Sparkles className="size-5" />
      </Button>
    ),
  },
};

/** "Do not disturb" on: the filled sign and, on a desktop, when it ends (UL-755). */
export const DoNotDisturbOn: Story = {
  loaders: withApiMocks(
    http.get('*/api/users/me/dnd', () =>
      HttpResponse.json({ until: new Date(Date.now() + 60 * 60 * 1000).toISOString() }),
    ),
  ),
};
