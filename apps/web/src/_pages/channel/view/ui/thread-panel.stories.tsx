import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useQueryClient } from '@tanstack/react-query';
import { HttpResponse, delay, http } from 'msw';
import { useEffect } from 'react';
import { projectKeys } from '@/entities/project';
import { aiOfferedHandler, startApiMocks } from '@/shared/api-mocks';
import { ThreadPanel } from './thread-panel';

const CHANNEL = '019a8f00-0000-7000-8000-000000000101';
const ROOT = '019a8f00-0000-7000-8000-000000000301';

const thread = {
  root: {
    id: ROOT,
    seq: '1',
    channelId: CHANNEL,
    authorId: '019a8f00-0000-7000-8000-000000000201',
    clientMsgId: '019a8f00-0000-7000-8000-000000000311',
    body: 'We take PostgreSQL for the main database',
    createdAt: '2026-11-30T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  },
  replies: [],
  hasMore: false,
};

/** Beside an empty feed, for a member of the project (what the sidebar has loaded). */
function Panel({ hasAssistant }: { hasAssistant: boolean }) {
  const queryClient = useQueryClient();
  useEffect(() => {
    queryClient.setQueryData(projectKeys.list('alpha-team'), [
      { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
    ]);
  }, [queryClient]);
  return (
    <div className="flex h-dvh justify-end">
      <ThreadPanel
        workspaceSlug="alpha-team"
        channelId={CHANNEL}
        rootId={ROOT}
        isArchived={false}
        canModerate={false}
        projectKey="WEB"
        suggestTasksIn={hasAssistant ? 'WEB' : null}
      />
    </div>
  );
}

const answering = (isLoaded: boolean) => [
  async () => {
    await startApiMocks({
      workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
      handlers: [
        aiOfferedHandler(),
        http.get('*/api/channels/:channelId/messages/:rootId/replies', async () => {
          if (!isLoaded) await delay('infinite');
          return HttpResponse.json(thread);
        }),
      ],
    });
    return {};
  },
];

const meta = {
  title: 'Pages/ThreadPanel',
  component: Panel,
  parameters: { layout: 'fullscreen', nextjs: { appDirectory: true } },
  args: { hasAssistant: true },
  loaders: answering(true),
} satisfies Meta<typeof Panel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithoutAssistant: Story = { args: { hasAssistant: false } };

/** The actions are not there yet; their place is. */
export const Loading: Story = { loaders: answering(false) };

export const LoadingWithoutAssistant: Story = {
  args: { hasAssistant: false },
  loaders: answering(false),
};
